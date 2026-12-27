ALTER TABLE `events` ADD `live_reminder_announced` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `events` ADD `live_reminder_message_id` text;