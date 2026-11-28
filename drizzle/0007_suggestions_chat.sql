CREATE TABLE `suggestion_threads` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`owner_pi_uid` text NOT NULL,
	`owner_name` text NOT NULL,
	`owner_role` text NOT NULL,
	`kind` text NOT NULL,
	`status` text DEFAULT 'open' NOT NULL,
	`unread_admin` integer DEFAULT 0 NOT NULL,
	`unread_owner` integer DEFAULT 0 NOT NULL,
	`last_message_at` integer NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `suggestion_messages` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`thread_id` integer NOT NULL,
	`sender_pi_uid` text NOT NULL,
	`sender_name` text NOT NULL,
	`is_admin` integer DEFAULT 0 NOT NULL,
	`body` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`thread_id`) REFERENCES `suggestion_threads`(`id`) ON UPDATE NO ACTION ON DELETE NO ACTION
);
