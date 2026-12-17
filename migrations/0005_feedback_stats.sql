-- Provenance of ERC-8004 feedback, aggregated per agent (see docs/feedback-provenance-plan.md).
-- Only counts are stored, never client addresses. Stage A fills the client columns, stage B the entry columns; each stage leaves the other's columns alone.
CREATE TABLE IF NOT EXISTS agent_feedback_stats (
  agent_id             INTEGER PRIMARY KEY,
  a_checked_at         INTEGER,
  clients              INTEGER,   -- distinct clients (getClients)
  related_clients      INTEGER,   -- client is the agent's own owner, current owner or agent wallet
  peer_clients         INTEGER,   -- client owns (or is the wallet of) another registered agent
  contract_clients     INTEGER,   -- client address has contract code
  fresh_clients        INTEGER,   -- plain address with fewer than 10 outgoing transactions
  independent_clients  INTEGER,   -- plain address, 10+ outgoing transactions, no link found
  unclassified_clients INTEGER,   -- lookup failed
  b_checked_at         INTEGER,
  entries_read         INTEGER,   -- feedback entries read with readAllFeedback
  revoked_entries      INTEGER,
  top_client_share     REAL,      -- share of the entries written by the single most active client
  tags_json            TEXT       -- top tag pairs with counts, short printable strings only
);
