CREATE TABLE `notifications` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_pi_uid` text NOT NULL,
	`kind` text NOT NULL,
	`title` text NOT NULL,
	`title_en` text,
	`body` text NOT NULL,
	`body_en` text,
	`ref_type` text,
	`ref_id` integer,
	`read` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL
);
