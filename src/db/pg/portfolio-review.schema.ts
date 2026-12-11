import { sql } from "drizzle-orm";
import {
  boolean,
  index,
  integer,
  pgTable,
  text,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { organization } from "./better-auth-schema";
import { projects } from "./app.schema";

// Timestamps are stored as *text* (same column shape as the SQLite schema); see
// the note in pg/app.schema.ts.
const isoNow = sql`to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

// Recurring portfolio review schedules. Mirrors portfolio-review.schema.ts.
export const portfolioReviewSchedules = pgTable(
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
    enabled: boolean("enabled").notNull().default(true),
    dueAt: text("due_at").notNull(),
    lastRunAt: text("last_run_at"),
    createdAt: text("created_at").notNull().default(isoNow),
    updatedAt: text("updated_at").notNull().default(isoNow),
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

// One row per review run. Mirrors portfolio-review.schema.ts.
export const portfolioReviewRuns = pgTable(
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
    startedAt: text("started_at").notNull().default(isoNow),
    completedAt: text("completed_at"),
    durationMs: integer("duration_ms"),
    payloadJson: text("payload_json").notNull().default("{}"),
    errorJson: text("error_json"),
    errorMessage: text("error_message"),
    triggeredBy: text("triggered_by").notNull().default("system"),
    createdAt: text("created_at").notNull().default(isoNow),
  },
  (table) => [
    index("portfolio_review_runs_project_started_idx").on(
      table.projectId,
      table.startedAt,
    ),
    index("portfolio_review_runs_organization_idx").on(table.organizationId),
  ],
);
