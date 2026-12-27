-- Mainnet readiness sweep 2026-12-27.
-- Wallet provenance + audit, atomic first-3 promo counter, payout
-- destination snapshot, and a first-class refund state machine so a
-- refund-pending order can never be lost or double-paid.
ALTER TABLE users ADD COLUMN wallet_source TEXT;
--> statement-breakpoint
ALTER TABLE users ADD COLUMN wallet_updated_at INTEGER;
--> statement-breakpoint
ALTER TABLE users ADD COLUMN promo_free_used INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
UPDATE users SET promo_free_used = MIN(3, (SELECT COUNT(*) FROM orders WHERE orders.seller_pi_uid = users.pi_uid AND orders.status = 'completed'));
--> statement-breakpoint
CREATE TABLE wallet_address_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pi_uid TEXT NOT NULL,
  old_address TEXT,
  new_address TEXT,
  source TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
ALTER TABLE orders ADD COLUMN payout_destination TEXT;
--> statement-breakpoint
ALTER TABLE orders ADD COLUMN refund_status TEXT;
--> statement-breakpoint
ALTER TABLE orders ADD COLUMN refund_id TEXT;
--> statement-breakpoint
ALTER TABLE orders ADD COLUMN refund_txid TEXT;
--> statement-breakpoint
ALTER TABLE orders ADD COLUMN refund_amount_pi REAL;
--> statement-breakpoint
ALTER TABLE orders ADD COLUMN refund_destination TEXT;
--> statement-breakpoint
ALTER TABLE orders ADD COLUMN refund_error TEXT;
--> statement-breakpoint
ALTER TABLE orders ADD COLUMN refund_requested_at INTEGER;
--> statement-breakpoint
ALTER TABLE orders ADD COLUMN refund_completed_at INTEGER;
--> statement-breakpoint
-- Backfill: refunds previously recorded only as payout_error text become
-- tracked refund-pending rows (amount = full escrowed amount).
UPDATE orders SET refund_status = 'pending', refund_amount_pi = amount_pi, refund_requested_at = created_at
WHERE payout_error = 'refund_pending_admin' AND refund_status IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX orders_refund_id_unique ON orders (refund_id);
--> statement-breakpoint
CREATE UNIQUE INDEX orders_refund_txid_unique ON orders (refund_txid);
--> statement-breakpoint
-- One live payment intent per offer: two intents for the same offer could
-- both be paid, and the second fulfillment had nowhere to land.
UPDATE payment_intents SET status = 'failed'
WHERE offer_id IS NOT NULL AND status = 'awaiting_payment' AND pi_payment_id IS NULL
  AND id NOT IN (SELECT MAX(id) FROM payment_intents WHERE offer_id IS NOT NULL AND status = 'awaiting_payment' AND pi_payment_id IS NULL GROUP BY offer_id);
--> statement-breakpoint
CREATE UNIQUE INDEX payment_intents_active_offer_unique ON payment_intents (offer_id)
WHERE offer_id IS NOT NULL AND status = 'awaiting_payment' AND pi_payment_id IS NULL;
--> statement-breakpoint
CREATE INDEX orders_buyer_idx ON orders (buyer_pi_uid);
--> statement-breakpoint
CREATE INDEX orders_seller_idx ON orders (seller_pi_uid);
--> statement-breakpoint
CREATE INDEX gigs_seller_idx ON gigs (seller_pi_uid);
--> statement-breakpoint
CREATE INDEX messages_order_idx ON messages (order_id);
--> statement-breakpoint
CREATE INDEX notifications_user_idx ON notifications (user_pi_uid);
