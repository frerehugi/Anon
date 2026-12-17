// Feedback provenance: who writes the ERC-8004 feedback of an agent? Pure helpers for the paid JSON-RPC batches and the classification.
// Plan and the reasons for the limits: docs/feedback-provenance-plan.md. The paid calls go through the executor (see feedbackRun.ts).
import { decodeFunctionResult, encodeFunctionData, parseAbi } from "viem";
import { REPUTATION_REGISTRY } from "../constants.js";

const abi = parseAbi([
  "function getClients(uint256 agentId) view returns (address[])",
  "function readAllFeedback(uint256 agentId, address[] clientAddresses, string tag1, string tag2, bool includeRevoked) view returns (address[] clients, uint64[] feedbackIndexes, int128[] values, uint8[] valueDecimals, string[] tag1s, string[] tag2s, bool[] revokedStatuses)",
]);

/** The buy gateway answers 413 from about 150 KB; 200 agents of stage A (122 KB) still passed. Stay well under. */
export const MAX_BODY_CHARS = 110_000;
/** The executor reads at most 4 MB of a paid response; estimates stay under 3.5 MB so a batch is never cut. */
export const MAX_RESPONSE_CHARS = 3_500_000;
export const MAX_CALLS = 2000;
/** A plain address with fewer outgoing transactions than this counts as fresh. */
export const FRESH_NONCE = 10;

export interface Sized { body: number; response: number }

/** Greedy packing in the given order: a batch is closed when the next item would break the body, response or call limit. An item that alone exceeds a limit goes into `tooLarge`. */
export function pack<T>(items: T[], size: (t: T) => Sized & { calls?: number }): { batches: T[][]; tooLarge: T[] } {
  const batches: T[][] = [];
  const tooLarge: T[] = [];
  let cur: T[] = [];
  let body = 2, response = 2, calls = 0;
  for (const it of items) {
    const s = size(it);
    const n = s.calls ?? 1;
    if (s.body > MAX_BODY_CHARS - 2 || s.response > MAX_RESPONSE_CHARS || n > MAX_CALLS) { tooLarge.push(it); continue; }
    if (cur.length > 0 && (body + s.body > MAX_BODY_CHARS || response + s.response > MAX_RESPONSE_CHARS || calls + n > MAX_CALLS)) {
      batches.push(cur); cur = []; body = 2; response = 2; calls = 0;
    }
    cur.push(it); body += s.body; response += s.response; calls += n;
  }
  if (cur.length > 0) batches.push(cur);
  return { batches, tooLarge };
}

const call = (id: number, method: string, params: unknown[]) => ({ jsonrpc: "2.0", id, method, params });
const lc = (a: string) => a.toLowerCase();

// ---------- stage A1: clients of each agent ----------

export interface ClientsItem { agentId: number; repClients: number }
const CLIENTS_CALL_CHARS = JSON.stringify(call(99999, "eth_call", [{ to: REPUTATION_REGISTRY, data: encodeFunctionData({ abi, functionName: "getClients", args: [BigInt(999999)] }) }, "latest"])).length + 1;

/** Each client is a 32-byte word in the hex result, plus quotes and a fixed ABI head. */
export const clientsSize = (i: ClientsItem): Sized => ({ body: CLIENTS_CALL_CHARS, response: 280 + 70 * Math.max(0, i.repClients) });

export function clientsBatch(items: ClientsItem[]): { body: string; calls: { id: number; agentId: number }[] } {
  const calls = items.map((it, id) => ({ id, agentId: it.agentId }));
  const reqs = items.map((it, id) => call(id, "eth_call", [{ to: REPUTATION_REGISTRY, data: encodeFunctionData({ abi, functionName: "getClients", args: [BigInt(it.agentId)] }) }, "latest"]));
  return { body: JSON.stringify(reqs), calls };
}

function resultsById(text: string): Map<number, { result?: unknown; error?: unknown }> {
  const arr = JSON.parse(text);
  if (!Array.isArray(arr)) throw new Error("response is not a JSON-RPC batch");
  const m = new Map<number, { result?: unknown; error?: unknown }>();
  for (const it of arr) if (typeof it?.id === "number") m.set(it.id, it);
  return m;
}

/** agentId -> lower-case client addresses, or null when the call failed or could not be decoded. */
export function parseClients(text: string, calls: { id: number; agentId: number }[]): { byAgent: Map<number, string[] | null>; rpcErrors: number } {
  const res = resultsById(text);
  const byAgent = new Map<number, string[] | null>();
  let rpcErrors = 0;
  for (const c of calls) {
    const it = res.get(c.id);
    if (!it || it.error || typeof it.result !== "string") { if (it?.error) rpcErrors++; byAgent.set(c.agentId, null); continue; }
    try {
      const list = decodeFunctionResult({ abi, functionName: "getClients", data: it.result as `0x${string}` }) as readonly string[];
      byAgent.set(c.agentId, [...new Set(list.map(lc))]);
    } catch { byAgent.set(c.agentId, null); }
  }
  return { byAgent, rpcErrors };
}

// ---------- stage A2: what kind of address is a client? ----------

export interface AddressInfo { contract: boolean; nonce: number }
const ADDR_CALL_CHARS = JSON.stringify(call(99999, "eth_getCode", ["0x" + "0".repeat(40), "latest"])).length + 1;
const NONCE_CALL_CHARS = JSON.stringify(call(99999, "eth_getTransactionCount", ["0x" + "0".repeat(40), "latest"])).length + 1;

export const addressSize = (_a: string): Sized & { calls: number } => ({ body: ADDR_CALL_CHARS + NONCE_CALL_CHARS, response: 460, calls: 2 });

export function addressBatch(addresses: string[]): { body: string; addresses: string[] } {
  const reqs: object[] = [];
  addresses.forEach((a, i) => {
    reqs.push(call(i * 2, "eth_getCode", [a, "latest"]));
    reqs.push(call(i * 2 + 1, "eth_getTransactionCount", [a, "latest"]));
  });
  return { body: JSON.stringify(reqs), addresses };
}

/** An EIP-7702 delegation (code 0xef0100 + address, 23 bytes) is still a plain account. Only the length of the code is used. */
export function isContractCode(hex: string): boolean {
  const code = hex.toLowerCase();
  if (!/^0x[0-9a-f]*$/.test(code)) return false;
  const bytes = (code.length - 2) / 2;
  if (bytes === 0) return false;
  return !(code.startsWith("0xef0100") && bytes === 23);
}

export function parseAddresses(text: string, addresses: string[]): { info: Map<string, AddressInfo | null>; rpcErrors: number } {
  const res = resultsById(text);
  const info = new Map<string, AddressInfo | null>();
  let rpcErrors = 0;
  addresses.forEach((a, i) => {
    const code = res.get(i * 2), nonce = res.get(i * 2 + 1);
    const bad = !code || !nonce || code.error || nonce.error || typeof code.result !== "string" || typeof nonce.result !== "string" || !/^0x[0-9a-fA-F]+$/.test(nonce.result as string) || !/^0x[0-9a-fA-F]*$/.test(code.result as string);
    if (bad) { if (code?.error || nonce?.error) rpcErrors++; info.set(a, null); return; }
    info.set(a, { contract: isContractCode(code!.result as string), nonce: Number.parseInt(nonce!.result as string, 16) });
  });
  return { info, rpcErrors };
}

// ---------- classification (runs locally; only counts leave the job) ----------

export interface AgentAddresses { agentId: number; owner: string | null; ownerNow: string | null; wallet: string | null }

/** address -> ids of the agents that use it as owner, current owner or agent wallet. */
export function buildPeerIndex(all: AgentAddresses[]): Map<string, Set<number>> {
  const idx = new Map<string, Set<number>>();
  for (const a of all) for (const addr of [a.owner, a.ownerNow, a.wallet]) {
    if (!addr) continue;
    const k = lc(addr);
    (idx.get(k) ?? idx.set(k, new Set()).get(k)!).add(a.agentId);
  }
  return idx;
}

export interface ClientStats { clients: number; related: number; peer: number; contract: number; fresh: number; independent: number; unclassified: number }

/** Order of the tests matters: related first (own addresses), then peers (owners of other agents), then what the address itself shows. */
export function classifyClients(agent: AgentAddresses, clients: string[], peers: Map<string, Set<number>>, lookups: Map<string, AddressInfo | null>): ClientStats {
  const own = new Set([agent.owner, agent.ownerNow, agent.wallet].filter((x): x is string => !!x).map(lc));
  const s: ClientStats = { clients: 0, related: 0, peer: 0, contract: 0, fresh: 0, independent: 0, unclassified: 0 };
  for (const c0 of new Set(clients.map(lc))) {
    s.clients++;
    if (own.has(c0)) { s.related++; continue; }
    const users = peers.get(c0);
    if (users && [...users].some((id) => id !== agent.agentId)) { s.peer++; continue; }
    const info = lookups.get(c0);
    if (!info) { s.unclassified++; continue; }
    if (info.contract) s.contract++;
    else if (info.nonce < FRESH_NONCE) s.fresh++;
    else s.independent++;
  }
  return s;
}

/** Clients that need an address lookup: not an owner or wallet of any registered agent, and not looked up before. */
export function addressesToLookUp(clientLists: Iterable<string[]>, peers: Map<string, Set<number>>, known: Map<string, AddressInfo | null>): string[] {
  const out = new Set<string>();
  for (const list of clientLists) for (const c of list) {
    const k = lc(c);
    if (!peers.has(k) && !known.has(k)) out.add(k);
  }
  return [...out].sort();
}

// ---------- stage B: the entries themselves (sample) ----------

export interface FeedbackItem { agentId: number; repCount: number }
const FEEDBACK_CALL_CHARS = JSON.stringify(call(99999, "eth_call", [{ to: REPUTATION_REGISTRY, data: encodeFunctionData({ abi, functionName: "readAllFeedback", args: [BigInt(999999), [], "", "", false] }) }, "latest"])).length + 1;

/** About 354 bytes per entry were measured on the registry (214 entries = 75,776 bytes): 2 hex characters per byte, plus margin. */
export const feedbackSize = (i: FeedbackItem): Sized => ({ body: FEEDBACK_CALL_CHARS, response: 900 + 720 * Math.max(0, i.repCount) });

export function feedbackBatch(items: FeedbackItem[]): { body: string; calls: { id: number; agentId: number }[] } {
  const calls = items.map((it, id) => ({ id, agentId: it.agentId }));
  const reqs = items.map((it, id) => call(id, "eth_call", [{ to: REPUTATION_REGISTRY, data: encodeFunctionData({ abi, functionName: "readAllFeedback", args: [BigInt(it.agentId), [], "", "", false] }) }, "latest"]));
  return { body: JSON.stringify(reqs), calls };
}

export interface EntrySummary { entries: number; revoked: number; topClientShare: number; tags: { tag: string; n: number }[] }

/** Tags come from the chain and are untrusted: printable ASCII only, short. */
export const cleanTag = (s: string): string => s.replace(/[^\x20-\x7E]/g, "?").slice(0, 40);

export function summarizeEntries(clients: string[], tag1s: string[], tag2s: string[], revoked: boolean[]): EntrySummary {
  const n = clients.length;
  const perClient = new Map<string, number>();
  const tags = new Map<string, number>();
  let rev = 0;
  for (let i = 0; i < n; i++) {
    perClient.set(lc(clients[i]), (perClient.get(lc(clients[i])) ?? 0) + 1);
    const t1 = cleanTag(tag1s[i] ?? ""), t2 = cleanTag(tag2s[i] ?? "");
    const key = t1 || t2 ? `${t1}|${t2}` : "(none)";
    tags.set(key, (tags.get(key) ?? 0) + 1);
    if (revoked[i]) rev++;
  }
  const top = n === 0 ? 0 : Math.max(...perClient.values());
  return {
    entries: n, revoked: rev, topClientShare: n === 0 ? 0 : Math.round((top / n) * 1000) / 1000,
    tags: [...tags.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 5).map(([tag, c]) => ({ tag, n: c })),
  };
}

export function parseFeedback(text: string, calls: { id: number; agentId: number }[]): { byAgent: Map<number, EntrySummary | null>; rpcErrors: number } {
  const res = resultsById(text);
  const byAgent = new Map<number, EntrySummary | null>();
  let rpcErrors = 0;
  for (const c of calls) {
    const it = res.get(c.id);
    if (!it || it.error || typeof it.result !== "string") { if (it?.error) rpcErrors++; byAgent.set(c.agentId, null); continue; }
    try {
      const d = decodeFunctionResult({ abi, functionName: "readAllFeedback", data: it.result as `0x${string}` }) as readonly [readonly string[], readonly bigint[], readonly bigint[], readonly number[], readonly string[], readonly string[], readonly boolean[]];
      byAgent.set(c.agentId, summarizeEntries([...d[0]], [...d[4]], [...d[5]], [...d[6]]));
    } catch { byAgent.set(c.agentId, null); }
  }
  return { byAgent, rpcErrors };
}

/** mulberry32: a small seeded generator so a sample can be reproduced from its seed. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/** Stage B targets: every agent with at least five distinct clients, plus a seeded sample of the others, half single-client and half two-to-four-client agents. */
export function pickStageBTargets(rows: { agentId: number; clients: number; repCount: number }[], sample: number, seed: number): FeedbackItem[] {
  const fits = (r: { repCount: number }) => r.repCount > 0 && feedbackSize({ agentId: 0, repCount: r.repCount }).response <= MAX_RESPONSE_CHARS;
  const many = rows.filter((r) => r.clients >= 5 && fits(r));
  const draw = (pool: typeof rows, n: number): typeof rows => {
    const rand = rng(seed);
    const a = [...pool].sort((x, y) => x.agentId - y.agentId);
    for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
    return a.slice(0, n);
  };
  const half = Math.floor(sample / 2);
  const picked = [
    ...many,
    ...draw(rows.filter((r) => r.clients === 1 && fits(r)), half),
    ...draw(rows.filter((r) => r.clients >= 2 && r.clients <= 4 && fits(r)), sample - half),
  ];
  return picked.sort((x, y) => x.agentId - y.agentId).map((r) => ({ agentId: r.agentId, repCount: r.repCount }));
}
