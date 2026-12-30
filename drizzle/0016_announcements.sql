CREATE TABLE `announcements` (
	`slot_at` integer PRIMARY KEY NOT NULL,
	`channel_id` text NOT NULL,
	`messages` text DEFAULT '[]' NOT NULL
);
