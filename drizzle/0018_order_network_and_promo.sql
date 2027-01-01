-- Receipt truth (2027-01-01): store the network each order/intent money
-- actually moved on, and whether the first-3 commission-free promo applied.
-- Before this column existed PiGigz had never moved Mainnet money (Mainnet
-- money gate closed, no outgoing wallet), so legacy rows are Testnet.
ALTER TABLE orders ADD COLUMN network TEXT;
--> statement-breakpoint
ALTER TABLE orders ADD COLUMN commission_free_promo INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE payment_intents ADD COLUMN network TEXT;
--> statement-breakpoint
UPDATE orders SET network = 'testnet' WHERE network IS NULL;
--> statement-breakpoint
UPDATE payment_intents SET network = 'testnet' WHERE network IS NULL;
--> statement-breakpoint
-- A completed order with 0 commission and full-amount net can only be the
-- first-3 promo (minimum price 0.1 => minimum normal commission 0.01).
UPDATE orders SET commission_free_promo = 1
WHERE status = 'completed' AND commission_pi = 0 AND seller_net_pi = amount_pi;
