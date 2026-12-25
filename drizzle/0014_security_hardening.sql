-- Security hardening 2026-12-25: neutralize simulation orders so they can
-- never reach a real payout, dedupe payment identifiers (keeping the
-- earliest row), then enforce uniqueness in the DB.
UPDATE orders SET status = 'cancelled', payout_status = 'failed', payout_error = 'simulation_neutralized'
WHERE payment_status = 'simulated' AND status IN ('awaiting_delivery', 'delivered', 'disputed');
--> statement-breakpoint
UPDATE orders SET payout_status = 'failed', payout_error = 'simulation_neutralized'
WHERE payment_status = 'simulated' AND status = 'completed' AND (payout_status IS NULL OR payout_status IN ('pending', 'submitted', 'failed'));
--> statement-breakpoint
UPDATE orders SET status = 'cancelled', payment_status = 'failed', payout_status = 'failed', payout_error = 'duplicate_payment_neutralized'
WHERE pi_payment_id IS NOT NULL AND id NOT IN (SELECT MIN(id) FROM orders WHERE pi_payment_id IS NOT NULL GROUP BY pi_payment_id);
--> statement-breakpoint
UPDATE orders SET status = 'cancelled', payment_status = 'failed', payout_status = 'failed', payout_error = 'duplicate_payment_neutralized'
WHERE pi_txid IS NOT NULL AND id NOT IN (SELECT MIN(id) FROM orders WHERE pi_txid IS NOT NULL GROUP BY pi_txid);
--> statement-breakpoint
UPDATE orders SET pi_payment_id = NULL WHERE pi_payment_id IS NOT NULL AND id NOT IN (SELECT MIN(id) FROM orders WHERE pi_payment_id IS NOT NULL GROUP BY pi_payment_id);
--> statement-breakpoint
UPDATE orders SET pi_txid = NULL WHERE pi_txid IS NOT NULL AND id NOT IN (SELECT MIN(id) FROM orders WHERE pi_txid IS NOT NULL GROUP BY pi_txid);
--> statement-breakpoint
UPDATE orders SET payout_id = NULL WHERE payout_id IS NOT NULL AND id NOT IN (SELECT MIN(id) FROM orders WHERE payout_id IS NOT NULL GROUP BY payout_id);
--> statement-breakpoint
UPDATE orders SET payout_txid = NULL WHERE payout_txid IS NOT NULL AND id NOT IN (SELECT MIN(id) FROM orders WHERE payout_txid IS NOT NULL GROUP BY payout_txid);
--> statement-breakpoint
UPDATE payment_intents SET status = 'failed', pi_txid = NULL
WHERE pi_txid IS NOT NULL AND id NOT IN (SELECT MIN(id) FROM payment_intents WHERE pi_txid IS NOT NULL GROUP BY pi_txid);
--> statement-breakpoint
CREATE UNIQUE INDEX orders_pi_payment_id_unique ON orders (pi_payment_id);
--> statement-breakpoint
CREATE UNIQUE INDEX orders_pi_txid_unique ON orders (pi_txid);
--> statement-breakpoint
CREATE UNIQUE INDEX orders_payout_id_unique ON orders (payout_id);
--> statement-breakpoint
CREATE UNIQUE INDEX orders_payout_txid_unique ON orders (payout_txid);
--> statement-breakpoint
CREATE UNIQUE INDEX payment_intents_pi_txid_unique ON payment_intents (pi_txid);
