CREATE TABLE `ga4_connections` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`organization_id` text NOT NULL,
	`property_id` text NOT NULL,
	`property_name` text,
	`connected_by_user_id` text NOT NULL,
	`ga4_account_id` text,
	`connected_account_email` text,
	`created_at` text DEFAULT (current_timestamp) NOT NULL,
	`updated_at` text DEFAULT (current_timestamp) NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `ga4_connections_project_idx` ON `ga4_connections` (`project_id`);--> statement-breakpoint
CREATE INDEX `ga4_connections_organization_idx` ON `ga4_connections` (`organization_id`);--> statement-breakpoint
CREATE TABLE `url_inventory` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`organization_id` text NOT NULL,
	`url` text NOT NULL,
	`title` text,
	`first_seen_at` text DEFAULT (current_timestamp) NOT NULL,
	`last_seen_at` text DEFAULT (current_timestamp) NOT NULL,
	`last_audit_id` text,
	`status_code` integer,
	`fetch_class` text,
	`is_indexable` integer,
	`canonical_url` text,
	`word_count` integer,
	`internal_link_count` integer,
	`crawl_depth` integer,
	`in_sitemap` integer,
	`content_hash` text,
	`published_at` text,
	`last_modified_at` text,
	`sitemap_lastmod` text,
	`publish_date_source` text DEFAULT 'unverified' NOT NULL,
	`topic` text,
	`intent` text,
	`created_at` text DEFAULT (current_timestamp) NOT NULL,
	`updated_at` text DEFAULT (current_timestamp) NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `url_inventory_project_url_idx` ON `url_inventory` (`project_id`,`url`);--> statement-breakpoint
CREATE INDEX `url_inventory_organization_idx` ON `url_inventory` (`organization_id`);--> statement-breakpoint
CREATE TABLE `lifecycle_recommendations` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`organization_id` text NOT NULL,
	`url` text NOT NULL,
	`verdict` text NOT NULL,
	`requires_approval` integer DEFAULT false NOT NULL,
	`destructive_action` text DEFAULT 'none' NOT NULL,
	`proposed_action` text,
	`signals_json` text DEFAULT '{}' NOT NULL,
	`run_id` text,
	`status` text DEFAULT 'pending_approval' NOT NULL,
	`decided_by_user_id` text,
	`decided_at` text,
	`decision_note` text,
	`created_at` text DEFAULT (current_timestamp) NOT NULL,
	`updated_at` text DEFAULT (current_timestamp) NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `lifecycle_recommendations_open_unique_idx` ON `lifecycle_recommendations` (`project_id`,`url`,`verdict`) WHERE "lifecycle_recommendations"."status" = 'pending_approval';--> statement-breakpoint
CREATE INDEX `lifecycle_recommendations_project_status_idx` ON `lifecycle_recommendations` (`project_id`,`status`);--> statement-breakpoint
CREATE INDEX `lifecycle_recommendations_organization_idx` ON `lifecycle_recommendations` (`organization_id`);--> statement-breakpoint
CREATE TABLE `portfolio_review_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`organization_id` text NOT NULL,
	`cadence` text NOT NULL,
	`trigger` text DEFAULT 'manual' NOT NULL,
	`status` text DEFAULT 'running' NOT NULL,
	`started_at` text DEFAULT (current_timestamp) NOT NULL,
	`completed_at` text,
	`duration_ms` integer,
	`payload_json` text DEFAULT '{}' NOT NULL,
	`error_json` text,
	`error_message` text,
	`triggered_by` text DEFAULT 'system' NOT NULL,
	`created_at` text DEFAULT (current_timestamp) NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `portfolio_review_runs_project_started_idx` ON `portfolio_review_runs` (`project_id`,`started_at`);--> statement-breakpoint
CREATE INDEX `portfolio_review_runs_organization_idx` ON `portfolio_review_runs` (`organization_id`);--> statement-breakpoint
CREATE TABLE `portfolio_review_schedules` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`organization_id` text NOT NULL,
	`cadence` text NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`due_at` text NOT NULL,
	`last_run_at` text,
	`created_at` text DEFAULT (current_timestamp) NOT NULL,
	`updated_at` text DEFAULT (current_timestamp) NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `portfolio_review_schedules_project_cadence_idx` ON `portfolio_review_schedules` (`project_id`,`cadence`);--> statement-breakpoint
CREATE INDEX `portfolio_review_schedules_due_idx` ON `portfolio_review_schedules` (`due_at`);--> statement-breakpoint
CREATE INDEX `portfolio_review_schedules_organization_idx` ON `portfolio_review_schedules` (`organization_id`);--> statement-breakpoint
ALTER TABLE `audit_pages` ADD `published_at` text;--> statement-breakpoint
ALTER TABLE `audit_pages` ADD `last_modified_at` text;--> statement-breakpoint
ALTER TABLE `audit_pages` ADD `sitemap_lastmod` text;