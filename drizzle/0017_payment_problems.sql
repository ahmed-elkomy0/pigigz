-- Payment-problems fix pass 2026-12-29.
-- refund_submitted_at: claim timestamp so a refund stuck in "submitted"
-- (creator crashed before storing the refund id, or before submitting)
-- is reclaimable after a timeout instead of stuck forever, and so two
-- concurrent executeRefund calls cannot both submit on-chain.
ALTER TABLE orders ADD COLUMN refund_submitted_at INTEGER;
--> statement-breakpoint
-- accepted_intent_id: which payment intent atomically claimed this offer.
-- Two paid intents for one offer can no longer both fulfill into orders;
-- the loser becomes a tracked refund. A crash after claiming resumes
-- for the same intent instead of refunding a legitimate payment.
ALTER TABLE offers ADD COLUMN accepted_intent_id INTEGER;
--> statement-breakpoint
-- Append-only money audit trail: payout/refund/dispute/orphan events with
-- amounts and identifiers (never secrets), so every Pi that moves or
-- fails to move leaves a durable record beyond the order row's last state.
CREATE TABLE money_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER,
  kind TEXT NOT NULL,
  actor_pi_uid TEXT,
  amount_pi REAL,
  pi_payment_id TEXT,
  txid TEXT,
  detail TEXT,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX money_events_order_idx ON money_events (order_id);
