import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeFunctionData, encodeFunctionResult, parseAbi } from "viem";
import {
  MAX_BODY_CHARS, MAX_CALLS, MAX_RESPONSE_CHARS, addressBatch, addressesToLookUp, addressSize, buildPeerIndex, classifyClients, clientsBatch, clientsSize, feedbackBatch, feedbackSize,
  isContractCode, pack, parseAddresses, parseClients, parseFeedback, pickStageBTargets, summarizeEntries, type AddressInfo,
} from "../src/buyjobs/feedback.js";
import { runFeedback } from "../src/buyjobs/feedbackRun.js";
import { feedbackStatements, parseFeedbackRows, provenanceStats } from "../src/directory/feedback.js";
import { SqliteDb } from "../src/indexer/sqliteDb.js";
import type { Executor } from "../src/executor/executor.js";
import type { Fetcher } from "../src/net.js";

const abi = parseAbi([
  "function getClients(uint256 agentId) view returns (address[])",
  "function readAllFeedback(uint256 agentId, address[] clientAddresses, string tag1, string tag2, bool includeRevoked) view returns (address[] clients, uint64[] feedbackIndexes, int128[] values, uint8[] valueDecimals, string[] tag1s, string[] tag2s, bool[] revokedStatuses)",
]);
const A = (n: number) => "0x" + n.toString(16).padStart(40, "0");

test("pack closes batches at the body, response and call limits and sets aside what can never fit", () => {
  const items = Array.from({ length: 10 }, (_, i) => i);
  const byBody = pack(items, () => ({ body: MAX_BODY_CHARS / 3, response: 10 }));
  assert.deepEqual(byBody.batches.map((b) => b.length), [2, 2, 2, 2, 2]); // 2 * 36,666 + 2 is under the limit, 3 are not
  assert.deepEqual(byBody.batches.flat(), items); // order kept, every item once
  const byResponse = pack(items, () => ({ body: 10, response: MAX_RESPONSE_CHARS / 2 - 1 }));
  assert.ok(byResponse.batches.every((b) => b.length <= 2));
  const byCalls = pack(Array.from({ length: 5 }, (_, i) => i), () => ({ body: 10, response: 10, calls: MAX_CALLS / 2 }));
  assert.deepEqual(byCalls.batches.map((b) => b.length), [2, 2, 1]);
  const huge = pack([1, 2, 3], (i) => ({ body: 10, response: i === 2 ? MAX_RESPONSE_CHARS + 1 : 10 }));
  assert.deepEqual(huge.tooLarge, [2]);
  assert.deepEqual(huge.batches.flat(), [1, 3]);
  // real sizes: a batch of client lists stays under the gateway limit
  const clientItems = Array.from({ length: 2000 }, (_, i) => ({ agentId: 9000 + i, repClients: 1 }));
  for (const b of pack(clientItems, clientsSize).batches) assert.ok(clientsBatch(b).body.length < MAX_BODY_CHARS);
  for (const b of pack(Array.from({ length: 500 }, (_, i) => A(i + 1)), addressSize).batches) assert.ok(addressBatch(b).body.length < MAX_BODY_CHARS);
  for (const b of pack(Array.from({ length: 400 }, (_, i) => ({ agentId: 9000 + i, repCount: 1 })), feedbackSize).batches) assert.ok(feedbackBatch(b).body.length < MAX_BODY_CHARS);
});

test("client lists: decoded, lower-cased and de-duplicated; failures become null", () => {
  const items = [{ agentId: 5, repClients: 2 }, { agentId: 6, repClients: 1 }, { agentId: 7, repClients: 0 }];
  const b = clientsBatch(items);
  const ok = encodeFunctionResult({ abi, functionName: "getClients", result: [A(10), A(11), A(10)] as `0x${string}`[] });
  const text = JSON.stringify([{ id: 0, result: ok }, { id: 1, error: { code: -32000, message: "boom" } }, { id: 2, result: "0xzz" }]);
  const p = parseClients(text, b.calls);
  assert.deepEqual(p.byAgent.get(5), [A(10), A(11)]);
  assert.equal(p.byAgent.get(6), null);
  assert.equal(p.byAgent.get(7), null);
  assert.equal(p.rpcErrors, 1);
  assert.throws(() => parseClients("{}", b.calls), /batch/);
});

test("address lookups: contract, plain address, EIP-7702 delegation, missing answers", () => {
  const addrs = [A(1), A(2), A(3), A(4)];
  const b = addressBatch(addrs);
  assert.equal(JSON.parse(b.body).length, 8);
  const text = JSON.stringify([
    { id: 0, result: "0x6080604052" }, { id: 1, result: "0x1" },
    { id: 2, result: "0x" }, { id: 3, result: "0x2a" },
    { id: 4, result: "0xef0100" + "ab".repeat(20) }, { id: 5, result: "0x0" },
    { id: 6, result: "0x" }, { id: 7, error: { message: "x" } },
  ]);
  const { info, rpcErrors } = parseAddresses(text, addrs);
  assert.deepEqual(info.get(A(1)), { contract: true, nonce: 1 });
  assert.deepEqual(info.get(A(2)), { contract: false, nonce: 42 });
  assert.deepEqual(info.get(A(3)), { contract: false, nonce: 0 }); // delegated plain account
  assert.equal(info.get(A(4)), null);
  assert.equal(rpcErrors, 1);
  assert.equal(isContractCode("0x"), false);
  assert.equal(isContractCode("0xef0100" + "00".repeat(20)), false);
  assert.equal(isContractCode("0xef0100" + "00".repeat(21)), true);
});

test("classification: related first, then peers, then what the address itself shows", () => {
  const O1 = A(101), P = A(102), W = A(103);
  const agents = [
    { agentId: 1, owner: O1, ownerNow: null, wallet: W },
    { agentId: 2, owner: P, ownerNow: null, wallet: null },
  ];
  const peers = buildPeerIndex(agents);
  const lookups = new Map<string, AddressInfo | null>([
    [A(1), { contract: true, nonce: 5 }], [A(2), { contract: false, nonce: 3 }], [A(3), { contract: false, nonce: 10 }], [A(4), null],
  ]);
  const s = classifyClients(agents[0], [O1.toUpperCase().replace("0X", "0x"), W, P, A(1), A(2), A(3), A(4), A(5), A(3)], peers, lookups);
  assert.deepEqual(s, { clients: 8, related: 2, peer: 1, contract: 1, fresh: 1, independent: 1, unclassified: 2 }); // A(3) twice counts once; A(5) was never looked up
  assert.equal(s.clients, s.related + s.peer + s.contract + s.fresh + s.independent + s.unclassified);
  // an owner is a peer for other agents, related for its own
  assert.equal(classifyClients(agents[1], [P], peers, lookups).related, 1);
  assert.equal(classifyClients(agents[1], [O1], peers, lookups).peer, 1);
  assert.deepEqual(addressesToLookUp([[O1, A(1), A(2)], [A(2), A(9)]], peers, new Map([[A(1), null]])), [A(2), A(9)].sort()); // owners and cached ones are skipped
});

test("entries: summary of tags, revoked and the share of the top client, tags cleaned", () => {
  const clients = [A(1), A(1), A(1), A(2)];
  const s = summarizeEntries(clients, ["settled", "settled", "settled", "x\u0007y"], ["chainstack.celo", "chainstack.celo", "", ""], [false, true, false, false]);
  assert.equal(s.entries, 4);
  assert.equal(s.revoked, 1);
  assert.equal(s.topClientShare, 0.75);
  assert.deepEqual(s.tags, [{ tag: "settled|chainstack.celo", n: 2 }, { tag: "settled|", n: 1 }, { tag: "x?y|", n: 1 }]);
  assert.deepEqual(summarizeEntries([], [], [], []), { entries: 0, revoked: 0, topClientShare: 0, tags: [] });
  const b = feedbackBatch([{ agentId: 9, repCount: 4 }]);
  const enc = encodeFunctionResult({ abi, functionName: "readAllFeedback", result: [clients as `0x${string}`[], [BigInt(0), BigInt(1), BigInt(2), BigInt(0)], [BigInt(100), BigInt(100), BigInt(100), BigInt(90)], [0, 0, 0, 0], ["settled", "settled", "settled", "x"], ["chainstack.celo", "chainstack.celo", "", ""], [false, true, false, false]] });
  const p = parseFeedback(JSON.stringify([{ id: 0, result: enc }]), b.calls);
  assert.equal(p.byAgent.get(9)?.entries, 4);
});

test("stage B targets: every agent with five or more clients plus a reproducible seeded draw", () => {
  const rows = Array.from({ length: 200 }, (_, i) => ({ agentId: i + 1, clients: i < 3 ? 6 : i < 100 ? 1 : 3, repCount: i % 7 + 1 }));
  rows.push({ agentId: 999, clients: 8, repCount: 6000 }); // 6,000 entries would not fit one response: not picked
  const a = pickStageBTargets(rows, 20, 7);
  const b = pickStageBTargets(rows, 20, 7);
  const c = pickStageBTargets(rows, 20, 8);
  assert.deepEqual(a, b);
  assert.notDeepEqual(a, c);
  assert.equal(a.length, 3 + 20);
  for (const id of [1, 2, 3]) assert.ok(a.some((x) => x.agentId === id));
  assert.ok(!a.some((x) => x.agentId === 999));
  assert.equal(new Set(a.map((x) => x.agentId)).size, a.length);
});

test("ingest rows: strict validation, stage columns merge, counts must add up", async () => {
  assert.equal(parseFeedbackRows([], 1).ok, false);
  assert.equal(parseFeedbackRows([{ agentId: 1 }], 1).ok, false); // no data
  assert.equal(parseFeedbackRows([{ agentId: 1, clients: 2, related: 1 }], 1).ok, false); // stage A counts come together
  assert.equal(parseFeedbackRows([{ agentId: 1, clients: 3, related: 1, peer: 1, contract: 0, fresh: 0, independent: 0, unclassified: 0 }], 1).ok, false); // 2 != 3
  assert.equal(parseFeedbackRows([{ agentId: 1, entriesRead: 3, revoked: 0, topClientShare: 2, tags: [] }], 1).ok, false);
  assert.equal(parseFeedbackRows([{ agentId: 1, entriesRead: 3, revoked: 0, topClientShare: 0.5, tags: [{ tag: "a\nb", n: 1 }] }], 1).ok, false);
  assert.equal(parseFeedbackRows([{ agentId: 1, entriesRead: 3 }], 1).ok, false); // stage B fields come together
  const db = new SqliteDb();
  db.migrate();
  const good = parseFeedbackRows([
    { agentId: 1, clients: 4, related: 1, peer: 1, contract: 0, fresh: 1, independent: 1, unclassified: 0 },
    { agentId: 2, clients: 1, related: 0, peer: 0, contract: 0, fresh: 0, independent: 1, unclassified: 0 },
  ], 1000);
  assert.ok(good.ok);
  if (!good.ok) return;
  for (const s of feedbackStatements(good.rows)) assert.ok((s.params?.length ?? 0) <= 100);
  await db.batch(feedbackStatements(good.rows));
  const b = parseFeedbackRows([{ agentId: 1, entriesRead: 9, revoked: 1, topClientShare: 0.5, tags: [{ tag: "settled|x", n: 9 }] }], 2000);
  assert.ok(b.ok);
  if (!b.ok) return;
  await db.batch(feedbackStatements(b.rows));
  const row = (await db.all<Record<string, unknown>>("SELECT * FROM agent_feedback_stats WHERE agent_id = 1"))[0];
  assert.equal(row.clients, 4); // stage B left the stage A columns alone
  assert.equal(row.a_checked_at, 1000);
  assert.equal(row.entries_read, 9);
  assert.equal(row.b_checked_at, 2000);
  assert.equal(row.tags_json, JSON.stringify([{ tag: "settled|x", n: 9 }]));
  const again = parseFeedbackRows([{ agentId: 1, clients: 5, related: 1, peer: 1, contract: 0, fresh: 1, independent: 2, unclassified: 0 }], 3000);
  assert.ok(again.ok);
  if (again.ok) await db.batch(feedbackStatements(again.rows));
  const row2 = (await db.all<Record<string, unknown>>("SELECT * FROM agent_feedback_stats WHERE agent_id = 1"))[0];
  assert.equal(row2.clients, 5);
  assert.equal(row2.entries_read, 9); // stage A rerun keeps the stage B result
  const st = await provenanceStats(db);
  assert.equal(st.agentsChecked, 2);
  assert.equal(st.independent, 3);
  assert.equal(st.agentsWithThreeIndependentClients, 0);
  assert.equal(st.entriesSampledAgents, 1);
  db.close();
});

// ---- the job, end to end, with a fake executor and a fake index ----
const O1 = A(101), O2 = A(102), P = A(103), O4 = A(104);
const rows = [
  { agentId: 1, owner: O1, ownerNow: null, agentWallet: null, repClients: 3, repCount: 3 },
  { agentId: 2, owner: O2, ownerNow: null, agentWallet: null, repClients: 1, repCount: 5 },
  { agentId: 3, owner: P, ownerNow: null, agentWallet: null, repClients: 6, repCount: 6 },
  { agentId: 4, owner: O4, ownerNow: null, agentWallet: null, repClients: null, repCount: null },
];
const clientsOf: Record<number, string[]> = {
  1: [O1, P, A(1)], 2: [A(2)], 3: [A(50), A(1), A(3), A(4), A(5), A(6)],
};
const code: Record<string, string> = { [A(50)]: "0x6080" };
const nonce: Record<string, number> = { [A(1)]: 50, [A(2)]: 2, [A(3)]: 20, [A(4)]: 30, [A(5)]: 11, [A(6)]: 99, [A(50)]: 1 };

function fakeSetup(opts: { failAt?: string } = {}) {
  const requests: { id: string; experiment: string; approvalId?: string }[] = [];
  const ingested: { path: string; auth?: string; rows: any[] }[] = [];
  const ex = {
    check: async () => ({ allow: true, reasons: [] }),
    execute: async (req: any) => {
      requests.push({ id: req.id, experiment: req.experiment, approvalId: req.approvalId });
      if (opts.failAt && req.id.endsWith(opts.failAt)) return { decision: { allow: true, reasons: [] }, status: "uncertain", detail: "timeout" };
      const arr = JSON.parse(req.body);
      const out = arr.map((r: any) => {
        if (r.method === "eth_getCode") return { id: r.id, result: code[r.params[0]] ?? "0x" };
        if (r.method === "eth_getTransactionCount") return { id: r.id, result: "0x" + (nonce[r.params[0]] ?? 0).toString(16) };
        const fn = decodeFunctionData({ abi, data: r.params[0].data });
        const id = Number(fn.args[0]);
        if (fn.functionName === "getClients") return { id: r.id, result: encodeFunctionResult({ abi, functionName: "getClients", result: (clientsOf[id] ?? []) as `0x${string}`[] }) };
        const cl = clientsOf[id] ?? [];
        const entries = cl.concat(id === 3 ? [A(50), A(50)] : []);
        return { id: r.id, result: encodeFunctionResult({ abi, functionName: "readAllFeedback", result: [entries as `0x${string}`[], entries.map((_, i) => BigInt(i)), entries.map(() => BigInt(100)), entries.map(() => 0), entries.map(() => "settled"), entries.map(() => "chainstack.celo"), entries.map(() => false)] }) };
      });
      return { decision: { allow: true, reasons: [] }, status: "settled", txHash: "0x" + "ab".repeat(32), body: JSON.stringify(out) };
    },
  } as unknown as Executor;
  const f: Fetcher = async (url, init) => {
    if (url.includes("/v1/agent-addresses")) return { status: 200, headers: new Headers(), body: JSON.stringify({ rows }) };
    if (url.includes("/v1/ingest/feedback-stats")) { ingested.push({ path: url, auth: (init?.headers as any)?.authorization, rows: JSON.parse(init!.body!).rows }); return { status: 200, headers: new Headers(), body: "{}" }; }
    throw new Error("unexpected " + url);
  };
  return { ex, f, requests, ingested };
}
const base = () => ({
  indexUrl: "https://idx.example", readToken: "r", approvalId: "feedback", a2MaxUsdc: 0.3, sample: 1, stageB: true, seed: 1,
  now: () => new Date("2026-12-01T10:00:00Z"), cachePath: join(mkdtempSync(join(tmpdir(), "fb-cache-")), "cache.json"), reportDir: mkdtempSync(join(tmpdir(), "fb-report-")),
});

test("feedback dry run: plans, checks the policy, pays and stores nothing", async () => {
  const s = fakeSetup();
  const out: any = await runFeedback(s.ex, s.f, { ...base(), live: false });
  assert.equal(out.status, "dry_run");
  assert.equal(out.plan.agentsWithFeedback, 3);
  assert.equal(out.plan.a1.batches, 1);
  assert.equal(out.plan.a1.costUsdc, "0.01");
  assert.equal(out.decision.allow, true);
  assert.equal(s.requests.length, 0);
  assert.equal(s.ingested.length, 0);
});

test("feedback live: classifies locally, pays A1, A2 and B, stores only counts, then resumes from the cache for free", async () => {
  const s = fakeSetup();
  const o = { ...base(), live: true, writeToken: "w" };
  const out: any = await runFeedback(s.ex, s.f, o);
  assert.deepEqual(s.requests.map((r) => r.id), ["feedback-20261201100000-a1-1", "feedback-20261201100000-a2-1", "feedback-20261201100000-b-1"]);
  assert.ok(s.requests.every((r) => r.experiment === "feedback" && r.approvalId === "feedback"));
  assert.equal(out.paymentsCount, 3);
  assert.equal(out.stageA.agents, 3);
  assert.deepEqual({ ...out.stageA }, { agents: 3, clients: 10, related: 1, peer: 1, contract: 1, fresh: 1, independent: 6, unclassified: 0, agentsWithThreeIndependent: 1, agentsWithoutIndependent: 1 });
  const a = s.ingested[0];
  assert.equal(a.auth, "Bearer w");
  const byId = Object.fromEntries(a.rows.map((r) => [r.agentId, r]));
  assert.deepEqual(byId[1], { agentId: 1, clients: 3, related: 1, peer: 1, contract: 0, fresh: 0, independent: 1, unclassified: 0 });
  assert.deepEqual(byId[2], { agentId: 2, clients: 1, related: 0, peer: 0, contract: 0, fresh: 1, independent: 0, unclassified: 0 });
  assert.deepEqual(byId[3], { agentId: 3, clients: 6, related: 0, peer: 0, contract: 1, fresh: 0, independent: 5, unclassified: 0 });
  // no address of a client leaves the job
  const sent = JSON.stringify(s.ingested);
  for (const c of [A(1), A(2), A(3), A(50), O1, P]) assert.ok(!sent.includes(c.slice(2)), `address ${c} was sent`);
  // stage B: agent 3 (six clients) and one seeded pick among agents with 2-4 clients (agent 1)
  const b = s.ingested[1].rows.map((r) => r.agentId).sort();
  assert.deepEqual(b, [1, 3]);
  const r3 = s.ingested[1].rows.find((r) => r.agentId === 3);
  assert.equal(r3.entriesRead, 8);
  assert.equal(r3.topClientShare, 0.375); // three of eight entries from the same client
  assert.deepEqual(r3.tags, [{ tag: "settled|chainstack.celo", n: 8 }]);
  assert.equal(out.stageB.entries, 11);
  assert.ok(existsSync(out.file));

  // second run: everything cached, nothing is paid, the index gets the same counts again
  const s2 = fakeSetup();
  const again: any = await runFeedback(s2.ex, s2.f, { ...o });
  assert.equal(s2.requests.length, 0);
  assert.equal(again.paymentsCount, 0);
  assert.deepEqual(again.stageA, out.stageA);
  assert.equal(s2.ingested.length, 2);
});

test("feedback: A2 above the budget stops after A1 with the client lists cached; a payment that is not settled stops the job and keeps what was paid", async () => {
  const s = fakeSetup();
  const o = { ...base(), live: true, writeToken: "w", a2MaxUsdc: 0 };
  const out: any = await runFeedback(s.ex, s.f, o);
  assert.equal(out.status, "a2_over_budget");
  assert.equal(out.a2Plan.addressesToLookUp, 7);
  assert.equal(s.requests.length, 1);
  assert.equal(s.ingested.length, 0);
  assert.match(out.note, /--a2-max/);

  const s2 = fakeSetup({ failAt: "a2-1" });
  const stopped: any = await runFeedback(s2.ex, s2.f, { ...o, a2MaxUsdc: 0.3 });
  assert.equal(stopped.status, "uncertain");
  assert.equal(stopped.stoppedAt, "a2-1");
  assert.equal(s2.requests.length, 1); // A1 came from the cache of the first run
  assert.equal(s2.ingested.length, 0);

  const s3 = fakeSetup();
  await assert.rejects(runFeedback(s3.ex, s3.f, { ...base(), live: true }), /INDEX_WRITE_TOKEN/);
});
