import {
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";
import { organization } from "./better-auth-schema";
import { projects } from "./app.schema";

// Recurring portfolio review schedules (issue #2 cadence): one row per project
// and cadence. The cron flips dueAt forward after each run; runs never delete,
// noindex, merge, or redirect anything.
export const portfolioReviewSchedules = sqliteTable(
  "portfolio_review_schedules",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    cadence: text("cadence", {
      enum: ["monthly", "quarterly", "half_yearly", "annually"],
    }).notNull(),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    // ISO timestamp; the scheduler claims rows with dueAt <= now and advances
    // dueAt by the cadence length immediately (pre-retry-storm semantics, same
    // as scheduled rank checks).
    dueAt: text("due_at").notNull(),
    lastRunAt: text("last_run_at"),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(current_timestamp)`),
    updatedAt: text("updated_at")
      .notNull()
      .default(sql`(current_timestamp)`),
  },
  (table) => [
    uniqueIndex("portfolio_review_schedules_project_cadence_idx").on(
      table.projectId,
      table.cadence,
    ),
    index("portfolio_review_schedules_due_idx").on(table.dueAt),
    index("portfolio_review_schedules_organization_idx").on(
      table.organizationId,
    ),
  ],
);

// One row per review run. payloadJson holds the FULL run output (inputs, data
// availability per source, inventory counts, verdicts, recommendation ids) and
// errorJson the full failure payload — every run is auditable after the fact.
export const portfolioReviewRuns = sqliteTable(
  "portfolio_review_runs",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    cadence: text("cadence", {
      enum: ["monthly", "quarterly", "half_yearly", "annually", "manual"],
    }).notNull(),
    trigger: text("trigger", { enum: ["cron", "telegram", "manual", "mcp"] })
      .notNull()
      .default("manual"),
    status: text("status", { enum: ["running", "completed", "failed"] })
      .notNull()
      .default("running"),
    startedAt: text("started_at")
      .notNull()
      .default(sql`(current_timestamp)`),
    completedAt: text("completed_at"),
    durationMs: integer("duration_ms"),
    payloadJson: text("payload_json").notNull().default("{}"),
    errorJson: text("error_json"),
    errorMessage: text("error_message"),
    // Who ran it (user id, or "system"/"telegram" for automated triggers).
    triggeredBy: text("triggered_by").notNull().default("system"),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(current_timestamp)`),
  },
  (table) => [
    index("portfolio_review_runs_project_started_idx").on(
      table.projectId,
      table.startedAt,
    ),
    index("portfolio_review_runs_organization_idx").on(table.organizationId),
  ],
);
