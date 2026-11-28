CREATE TABLE `favorites` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_pi_uid` text NOT NULL,
	`gig_id` integer NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`gig_id`) REFERENCES `gigs` (`id`)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `favorites_user_gig_unique` ON `favorites` (`user_pi_uid`, `gig_id`);
