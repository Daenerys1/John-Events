ALTER TABLE `events` ADD `reminder_hour_sent` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `events` ADD `reminder_start_sent` integer DEFAULT false NOT NULL;