ALTER TABLE `orders` ADD COLUMN `payment_completed_at` integer;
--> statement-breakpoint
ALTER TABLE `orders` ADD COLUMN `payout_submitted_at` integer;
--> statement-breakpoint
ALTER TABLE `orders` ADD COLUMN `payout_completed_at` integer;
