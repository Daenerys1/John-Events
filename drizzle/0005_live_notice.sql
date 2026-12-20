ALTER TABLE `events` ADD `live_announced` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `events` ADD `live_message_id` text;