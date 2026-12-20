ALTER TABLE `events` ADD `potluck_sheet_id` text;--> statement-breakpoint
ALTER TABLE `events` ADD `potluck_sheet_url` text;--> statement-breakpoint
ALTER TABLE `events` ADD `potluck_message_id` text;--> statement-breakpoint
ALTER TABLE `events` ADD `potluck_reminder_sent` integer DEFAULT false NOT NULL;