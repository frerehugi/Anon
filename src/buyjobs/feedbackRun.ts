// The feedback provenance job: reads who writes the ERC-8004 feedback, classifies the clients locally, stores only counts in the index.
// Payments go through the executor (allowlist, approval "feedback", ledger). Paid data is cached on disk after every batch, so a stopped run
// continues without paying again. Plan, limits and cost: docs/feedback-provenance-plan.md.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Fetcher } from "../net.js";
import type { PayRequest } from "../executor/engine.js";
import type { Executor } from "../executor/executor.js";
import { toAtomic } from "../executor/policy.js";
import {
  addressBatch, addressesToLookUp, addressSize, buildPeerIndex, classifyClients, clientsBatch, clientsSize, feedbackBatch, feedbackSize, pack, parseAddresses, parseClients, parseFeedback,
  pickStageBTargets, type AddressInfo, type AgentAddresses, type ClientsItem, type EntrySummary,
} from "./feedback.js";

const URL_RPC = "https://gateway.usebuy.ai/chainstack/celo";
const COST_PER_BATCH = 0.01;

export interface FeedbackOpts {
  indexUrl: string;
  readToken: string;
  writeToken?: string; // only needed for a live run
  live: boolean;
  approvalId: string;
  /** Test aid: only the first N agents with feedback. */
  limit?: number;
  /** Stop after stage A1 when the A2 lookups would cost more than this many USDC. */
  a2MaxUsdc: number;
  /** Stage B: how many agents besides those with five or more clients. 0 with stageB=false skips it. */
  sample: number;
  stageB: boolean;
  seed?: number;
  cachePath: string;
  reportDir?: string;
  now?: () => Date;
}

interface Cache { version: 1; clients: Record<string, string[]>; lookups: Record<string, AddressInfo>; entries: Record<string, EntrySummary> }
const emptyCache = (): Cache => ({ version: 1, clients: {}, lookups: {}, entries: {} });
function loadCache(path: string): Cache {
  if (!existsSync(path)) return emptyCache();
  const c = JSON.parse(readFileSync(path, "utf8"));
  return c?.version === 1 ? c : emptyCache();
}
function saveCache(path: string, c: Cache) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(c));
}

const hdr = (t: string) => ({ authorization: `Bearer ${t}` });
const cost = (batches: number) => (batches * COST_PER_BATCH).toFixed(2);

interface AddrRow { agentId: number; owner: string; ownerNow: string | null; agentWallet: string | null; repClients: number | null; repCount: number | null }

async function loadAddressRows(f: Fetcher, o: FeedbackOpts): Promise<AddrRow[]> {
  const out: AddrRow[] = [];
  let after = 0;
  for (;;) {
    const r = await f(`${o.indexUrl}/v1/agent-addresses?after=${after}&limit=5000`, { headers: hdr(o.readToken), maxBytes: 3_000_000 });
    if (r.status !== 200) throw new Error(`index agent-addresses failed: HTTP ${r.status}`);
    const rows: AddrRow[] = JSON.parse(r.body).rows ?? [];
    out.push(...rows);
    if (rows.length < 5000) break;
    after = rows[rows.length - 1].agentId;
  }
  return out;
}

export async function runFeedback(ex: Executor, f: Fetcher, o: FeedbackOpts): Promise<unknown> {
  const now = o.now ?? (() => new Date());
  const start = now();
  const stamp = start.toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  const rows = await loadAddressRows(f, o);
  const agents: AgentAddresses[] = rows.map((r) => ({ agentId: r.agentId, owner: r.owner, ownerNow: r.ownerNow, wallet: r.agentWallet }));
  const byId = new Map(agents.map((a) => [a.agentId, a]));
  const peers = buildPeerIndex(agents);
  let targets = rows.filter((r) => (r.repCount ?? 0) > 0 && (r.repClients ?? 0) > 0);
  if (o.limit) targets = targets.slice(0, o.limit);
  if (targets.length === 0) return { status: "nothing to do", note: "no agent with feedback in the index (has the enrichment run?)" };

  const cache = loadCache(o.cachePath);
  const a1Todo: ClientsItem[] = targets.filter((t) => !(String(t.agentId) in cache.clients)).map((t) => ({ agentId: t.agentId, repClients: t.repClients ?? 0 }));
  const a1 = pack(a1Todo, clientsSize);
  const upperBoundClients = targets.reduce((s, t) => s + (t.repClients ?? 0), 0);
  const plan = {
    agentsInIndex: rows.length, agentsWithFeedback: targets.length, clientListsCached: targets.length - a1Todo.length,
    a1: { agents: a1Todo.length, batches: a1.batches.length, skippedTooLarge: a1.tooLarge.length, costUsdc: cost(a1.batches.length) },
    a2: { note: "needs the client lists first; at most one lookup per distinct client that is not an owner or wallet of a registered agent", upperBoundAddresses: upperBoundClients, a2MaxUsdc: o.a2MaxUsdc },
    stageB: o.stageB ? { sampleBesidesFiveOrMoreClients: o.sample } : "off",
  };
  const mk = (id: string, body: string): PayRequest => ({
    id, wallet: "ops", url: URL_RPC, method: "POST", body, token: "USDC", amount: toAtomic("0.01"), experiment: "feedback", approvalId: o.approvalId, maxResponseBytes: 4_000_000,
  });

  if (!o.live) {
    if (a1.batches.length === 0) return { plan, status: "dry_run", note: "all client lists are cached; stage A1 would pay nothing" };
    const first = mk(`feedback-${stamp}-a1-1`, clientsBatch(a1.batches[0]).body);
    return { plan, status: "dry_run", decision: await ex.check(first), note: "nothing paid" };
  }
  if (!o.writeToken) throw new Error("INDEX_WRITE_TOKEN is required in the environment for --live");

  const payments: { requestId: string; txHash?: string }[] = [];
  let rpcErrors = 0, unreadable = 0;
  const stopped = (at: string, res: { status: string; decision?: unknown; detail?: string }) => {
    saveCache(o.cachePath, cache);
    return { plan, stoppedAt: at, status: res.status, decision: res.decision, detail: res.detail, payments, note: "paid data is cached, a new run continues from here" };
  };

  // Stage A1: client lists
  for (const [k, items] of a1.batches.entries()) {
    const b = clientsBatch(items);
    const id = `feedback-${stamp}-a1-${k + 1}`;
    const res = await ex.execute(mk(id, b.body), { dryRun: false });
    if (res.status !== "settled") return stopped(`a1-${k + 1}`, res);
    payments.push({ requestId: id, txHash: res.txHash });
    try {
      const p = parseClients(res.body ?? "", b.calls);
      rpcErrors += p.rpcErrors;
      for (const [agentId, list] of p.byAgent) { if (list) cache.clients[String(agentId)] = list; else unreadable++; }
    } catch (e) { return stopped(`a1-${k + 1}`, { status: "settled", detail: `paid response unreadable: ${(e as Error).message}` }); }
    saveCache(o.cachePath, cache);
  }

  // Stage A2: what kind of address is each client?
  const known = new Map<string, AddressInfo | null>(Object.entries(cache.lookups));
  const lists = targets.map((t) => cache.clients[String(t.agentId)]).filter((l): l is string[] => Array.isArray(l));
  const need = addressesToLookUp(lists, peers, known);
  const a2 = pack(need, addressSize);
  const a2Plan = { addressesToLookUp: need.length, batches: a2.batches.length, costUsdc: cost(a2.batches.length), a2MaxUsdc: o.a2MaxUsdc };
  if (a2.batches.length * COST_PER_BATCH > o.a2MaxUsdc + 1e-9) {
    saveCache(o.cachePath, cache);
    return { plan, a2Plan, payments, status: "a2_over_budget", note: `stage A2 would cost ${a2Plan.costUsdc} USDC, above --a2-max ${o.a2MaxUsdc}. Client lists are cached; run again with a higher --a2-max to continue.` };
  }
  for (const [k, addrs] of a2.batches.entries()) {
    const b = addressBatch(addrs);
    const id = `feedback-${stamp}-a2-${k + 1}`;
    const res = await ex.execute(mk(id, b.body), { dryRun: false });
    if (res.status !== "settled") return stopped(`a2-${k + 1}`, res);
    payments.push({ requestId: id, txHash: res.txHash });
    try {
      const p = parseAddresses(res.body ?? "", b.addresses);
      rpcErrors += p.rpcErrors;
      for (const [addr, info] of p.info) if (info) { cache.lookups[addr] = info; known.set(addr, info); }
    } catch (e) { return stopped(`a2-${k + 1}`, { status: "settled", detail: `paid response unreadable: ${(e as Error).message}` }); }
    saveCache(o.cachePath, cache);
  }

  // Classification and ingest of stage A
  const post = async (rowsOut: object[]) => {
    for (let i = 0; i < rowsOut.length; i += 200) {
      const r = await f(`${o.indexUrl}/v1/ingest/feedback-stats`, { method: "POST", headers: { ...hdr(o.writeToken!), "content-type": "application/json" }, body: JSON.stringify({ rows: rowsOut.slice(i, i + 200) }), timeoutMs: 20_000 });
      if (r.status !== 200) return { httpStatus: r.status, detail: r.body.slice(0, 200) };
    }
    return null;
  };
  const totals = { agents: 0, clients: 0, related: 0, peer: 0, contract: 0, fresh: 0, independent: 0, unclassified: 0, agentsWithThreeIndependent: 0, agentsWithoutIndependent: 0 };
  const aRows: object[] = [];
  const clientsPerAgent: { agentId: number; clients: number; repCount: number }[] = [];
  for (const t of targets) {
    const list = cache.clients[String(t.agentId)];
    if (!list) continue;
    const s = classifyClients(byId.get(t.agentId)!, list, peers, known);
    aRows.push({ agentId: t.agentId, clients: s.clients, related: s.related, peer: s.peer, contract: s.contract, fresh: s.fresh, independent: s.independent, unclassified: s.unclassified });
    clientsPerAgent.push({ agentId: t.agentId, clients: s.clients, repCount: t.repCount ?? 0 });
    totals.agents++; totals.clients += s.clients; totals.related += s.related; totals.peer += s.peer; totals.contract += s.contract; totals.fresh += s.fresh; totals.independent += s.independent; totals.unclassified += s.unclassified;
    if (s.independent >= 3) totals.agentsWithThreeIndependent++;
    if (s.clients > 0 && s.independent === 0) totals.agentsWithoutIndependent++;
  }
  const failA = await post(aRows);
  if (failA) return { plan, a2Plan, payments, status: "ingest_failed", stoppedAt: "ingest A", ...failA };

  // Stage B: entries of a sample
  let stageB: unknown = "off";
  if (o.stageB) {
    const picked = pickStageBTargets(clientsPerAgent, o.sample, o.seed ?? Number(stamp.slice(0, 8)));
    const todo = picked.filter((p) => !(String(p.agentId) in cache.entries));
    const packed = pack(todo, feedbackSize);
    for (const [k, items] of packed.batches.entries()) {
      const b = feedbackBatch(items);
      const id = `feedback-${stamp}-b-${k + 1}`;
      const res = await ex.execute(mk(id, b.body), { dryRun: false });
      if (res.status !== "settled") return stopped(`b-${k + 1}`, res);
      payments.push({ requestId: id, txHash: res.txHash });
      try {
        const p = parseFeedback(res.body ?? "", b.calls);
        rpcErrors += p.rpcErrors;
        for (const [agentId, s] of p.byAgent) { if (s) cache.entries[String(agentId)] = s; else unreadable++; }
      } catch (e) { return stopped(`b-${k + 1}`, { status: "settled", detail: `paid response unreadable: ${(e as Error).message}` }); }
      saveCache(o.cachePath, cache);
    }
    const bRows = picked.filter((p) => cache.entries[String(p.agentId)]).map((p) => {
      const e = cache.entries[String(p.agentId)];
      return { agentId: p.agentId, entriesRead: e.entries, revoked: e.revoked, topClientShare: e.topClientShare, tags: e.tags };
    });
    if (bRows.length > 0) {
      const failB = await post(bRows);
      if (failB) return { plan, a2Plan, payments, status: "ingest_failed", stoppedAt: "ingest B", ...failB };
    }
    const tagTotals = new Map<string, number>();
    let entries = 0, revoked = 0;
    for (const r of bRows) { entries += r.entriesRead; revoked += r.revoked; for (const t of r.tags) tagTotals.set(t.tag, (tagTotals.get(t.tag) ?? 0) + t.n); }
    stageB = {
      agentsSampled: picked.length, agentsStored: bRows.length, skippedTooLarge: packed.tooLarge.length, entries, revoked,
      topTags: [...tagTotals.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([tag, n]) => ({ tag, n })),
      note: "tag counts are summed over the sampled agents only; the sample is all agents with five or more clients plus a seeded draw of the rest",
    };
  }

  const report = {
    date: start.toISOString(), source: "Chainstack Celo RPC, paid through buy (x402)", job: "feedback provenance", caveat: "'no link found' is a lower bound on relatedness, not proof of independence",
    agentsWithFeedback: targets.length, stageA: totals, a2: a2Plan, stageB, rpcErrors, unreadable, paymentsCount: payments.length, payments,
  };
  const dir = o.reportDir ?? "loop/audits";
  mkdirSync(dir, { recursive: true });
  const file = `${dir}/${start.toISOString().slice(0, 10)}-feedback-provenance-${stamp.slice(-6)}.json`;
  writeFileSync(file, JSON.stringify(report, null, 2) + "\n");
  return { ...report, payments: undefined, file };
}
