import type { Db, Stmt } from "../indexer/db.js";

// Storage and access for the feedback provenance job (docs/feedback-provenance-plan.md): aggregates per agent, never client addresses.

export interface FeedbackStatRow {
  agentId: number;
  /** Stage A: counts of distinct clients by kind. All seven are set together or not at all. */
  clients?: number; related?: number; peer?: number; contract?: number; fresh?: number; independent?: number; unclassified?: number;
  /** Stage B: what the sampled entries show. */
  entriesRead?: number; revoked?: number; topClientShare?: number; tags?: { tag: string; n: number }[];
}
export interface ParsedFeedbackRow extends FeedbackStatRow { checkedAt: number }

const nn = (v: unknown, max: number): number | undefined | null => (v === undefined || v === null ? undefined : typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= max ? v : null);

/** Validate untrusted rows from the ingest route. Anything unexpected is rejected, nothing is coerced. */
export function parseFeedbackRows(input: unknown, now: number): { ok: true; rows: ParsedFeedbackRow[] } | { ok: false; error: string } {
  if (!Array.isArray(input) || input.length === 0 || input.length > 500) return { ok: false, error: "rows must be a list of 1..500 entries" };
  const rows: ParsedFeedbackRow[] = [];
  for (const [i, r] of input.entries()) {
    if (typeof r !== "object" || r === null) return { ok: false, error: `row ${i}: not an object` };
    const o = r as Record<string, unknown>;
    const agentId = nn(o.agentId, 999_999_999);
    if (agentId === undefined || agentId === null) return { ok: false, error: `row ${i}: bad agentId` };
    const row: ParsedFeedbackRow = { agentId, checkedAt: now };
    for (const k of ["clients", "related", "peer", "contract", "fresh", "independent", "unclassified", "entriesRead", "revoked"] as const) {
      const v = nn(o[k], 100_000_000);
      if (v === null) return { ok: false, error: `row ${i}: bad ${k}` };
      if (v !== undefined) row[k] = v;
    }
    const a = [row.clients, row.related, row.peer, row.contract, row.fresh, row.independent, row.unclassified];
    if (a.some((x) => x !== undefined)) {
      if (a.some((x) => x === undefined)) return { ok: false, error: `row ${i}: the stage A counts come together` };
      if (row.related! + row.peer! + row.contract! + row.fresh! + row.independent! + row.unclassified! !== row.clients) return { ok: false, error: `row ${i}: the stage A counts do not add up to clients` };
    }
    if (o.topClientShare !== undefined && o.topClientShare !== null) {
      if (typeof o.topClientShare !== "number" || !(o.topClientShare >= 0 && o.topClientShare <= 1)) return { ok: false, error: `row ${i}: bad topClientShare` };
      row.topClientShare = o.topClientShare;
    }
    if (o.tags !== undefined && o.tags !== null) {
      if (!Array.isArray(o.tags) || o.tags.length > 5) return { ok: false, error: `row ${i}: bad tags` };
      const tags: { tag: string; n: number }[] = [];
      for (const t of o.tags) {
        if (typeof t !== "object" || t === null || typeof (t as { tag?: unknown }).tag !== "string" || !/^[\x20-\x7E]{1,40}$/.test((t as { tag: string }).tag) || nn((t as { n?: unknown }).n, 100_000_000) === null || (t as { n?: unknown }).n === undefined)
          return { ok: false, error: `row ${i}: bad tag entry` };
        tags.push({ tag: (t as { tag: string }).tag, n: (t as { n: number }).n });
      }
      row.tags = tags;
    }
    const b = [row.entriesRead, row.revoked, row.topClientShare, row.tags];
    if (b.some((x) => x !== undefined) && b.some((x) => x === undefined)) return { ok: false, error: `row ${i}: the stage B fields come together` };
    if (a.every((x) => x === undefined) && b.every((x) => x === undefined)) return { ok: false, error: `row ${i}: no data` };
    rows.push(row);
  }
  return { ok: true, rows };
}

const COLS = 13;
/** Upsert one stage without touching the other: a stage's columns are only overwritten when the new row carries them. */
export function feedbackStatements(rows: ParsedFeedbackRow[]): Stmt[] {
  const per = Math.floor(100 / COLS);
  const out: Stmt[] = [];
  for (let i = 0; i < rows.length; i += per) {
    const part = rows.slice(i, i + per);
    out.push({
      sql: `INSERT INTO agent_feedback_stats (agent_id, a_checked_at, clients, related_clients, peer_clients, contract_clients, fresh_clients, independent_clients, unclassified_clients, b_checked_at, entries_read, revoked_entries, top_client_share, tags_json)
        VALUES ${part.map(() => "(?,?,?,?,?,?,?,?,?,?,?,?,?,?)").join(",")}
        ON CONFLICT(agent_id) DO UPDATE SET
          a_checked_at=COALESCE(excluded.a_checked_at, a_checked_at), clients=COALESCE(excluded.clients, clients), related_clients=COALESCE(excluded.related_clients, related_clients),
          peer_clients=COALESCE(excluded.peer_clients, peer_clients), contract_clients=COALESCE(excluded.contract_clients, contract_clients), fresh_clients=COALESCE(excluded.fresh_clients, fresh_clients),
          independent_clients=COALESCE(excluded.independent_clients, independent_clients), unclassified_clients=COALESCE(excluded.unclassified_clients, unclassified_clients),
          b_checked_at=COALESCE(excluded.b_checked_at, b_checked_at), entries_read=COALESCE(excluded.entries_read, entries_read), revoked_entries=COALESCE(excluded.revoked_entries, revoked_entries),
          top_client_share=COALESCE(excluded.top_client_share, top_client_share), tags_json=COALESCE(excluded.tags_json, tags_json)`,
      params: part.flatMap((r) => {
        const a = r.clients !== undefined, b = r.entriesRead !== undefined;
        return [r.agentId, a ? r.checkedAt : null, r.clients ?? null, r.related ?? null, r.peer ?? null, r.contract ?? null, r.fresh ?? null, r.independent ?? null, r.unclassified ?? null,
          b ? r.checkedAt : null, r.entriesRead ?? null, r.revoked ?? null, r.topClientShare ?? null, r.tags ? JSON.stringify(r.tags) : null];
      }),
    });
  }
  return out;
}

export interface AgentAddressRow { agentId: number; owner: string; ownerNow: string | null; agentWallet: string | null; repClients: number | null; repCount: number | null }

/** Owners, wallets and raw reputation counts for the job's local classification, ascending by agent id. Public chain data only. */
export async function agentAddressRows(db: Db, opts: { after: number; limit: number }): Promise<AgentAddressRow[]> {
  const rows = await db.all<{ agent_id: number; owner: string; owner_now: string | null; agent_wallet: string | null; rep_clients: number | null; rep_count: number | null }>(
    `SELECT a.agent_id, a.owner, c.owner_now, c.agent_wallet, c.rep_clients, c.rep_count FROM agents a LEFT JOIN agent_chain c ON c.agent_id = a.agent_id
     WHERE a.agent_id > ? ORDER BY a.agent_id LIMIT ?`,
    [opts.after, Math.min(5000, Math.max(1, opts.limit))],
  );
  return rows.map((r) => ({ agentId: r.agent_id, owner: r.owner.toLowerCase(), ownerNow: r.owner_now, agentWallet: r.agent_wallet, repClients: r.rep_clients, repCount: r.rep_count }));
}

export interface ProvenanceStats {
  agentsChecked: number; // stage A done
  clients: number; related: number; peer: number; contract: number; fresh: number; independent: number; unclassified: number;
  agentsWithThreeIndependentClients: number;
  agentsWithoutIndependentClients: number; // checked agents with feedback but no unrelated, active plain-address client
  entriesSampledAgents: number; // stage B done
}

export async function provenanceStats(db: Db): Promise<ProvenanceStats> {
  const one = async (sql: string) => (await db.all<{ c: number | null }>(sql))[0]?.c ?? 0;
  const sum = (col: string) => one(`SELECT COALESCE(SUM(${col}), 0) AS c FROM agent_feedback_stats WHERE clients IS NOT NULL`);
  return {
    agentsChecked: await one("SELECT COUNT(*) AS c FROM agent_feedback_stats WHERE clients IS NOT NULL"),
    clients: await sum("clients"), related: await sum("related_clients"), peer: await sum("peer_clients"), contract: await sum("contract_clients"),
    fresh: await sum("fresh_clients"), independent: await sum("independent_clients"), unclassified: await sum("unclassified_clients"),
    agentsWithThreeIndependentClients: await one("SELECT COUNT(*) AS c FROM agent_feedback_stats WHERE independent_clients >= 3"),
    agentsWithoutIndependentClients: await one("SELECT COUNT(*) AS c FROM agent_feedback_stats WHERE clients > 0 AND independent_clients = 0"),
    entriesSampledAgents: await one("SELECT COUNT(*) AS c FROM agent_feedback_stats WHERE entries_read IS NOT NULL"),
  };
}
