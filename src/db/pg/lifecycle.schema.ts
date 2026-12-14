import { sql } from "drizzle-orm";
import {
  boolean,
  index,
  pgTable,
  text,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { organization } from "./better-auth-schema";
import { projects } from "./app.schema";

// Timestamps are stored as *text* (same column shape as the SQLite schema); see
// the note in pg/app.schema.ts.
const isoNow = sql`to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

// Lifecycle recommendations. Mirrors lifecycle.schema.ts.
export const lifecycleRecommendations = pgTable(
  "lifecycle_recommendations",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    url: text("url").notNull(),
    verdict: text("verdict", {
      enum: ["KEEP", "UPDATE", "MERGE", "PRUNE", "INVESTIGATE"],
    }).notNull(),
    requiresApproval: boolean("requires_approval").notNull().default(false),
    destructiveAction: text("destructive_action", {
      enum: ["none", "delete", "noindex", "merge", "redirect"],
    })
      .notNull()
      .default("none"),
    proposedAction: text("proposed_action"),
    signalsJson: text("signals_json").notNull().default("{}"),
    runId: text("run_id"),
    status: text("status", {
      enum: ["pending_approval", "approved", "rejected", "dismissed"],
    })
      .notNull()
      .default("pending_approval"),
    decidedByUserId: text("decided_by_user_id"),
    decidedAt: text("decided_at"),
    decisionNote: text("decision_note"),
    createdAt: text("created_at").notNull().default(isoNow),
    updatedAt: text("updated_at").notNull().default(isoNow),
  },
  (table) => [
    uniqueIndex("lifecycle_recommendations_open_unique_idx")
      .on(table.projectId, table.url, table.verdict)
      .where(sql`${table.status} = 'pending_approval'`),
    index("lifecycle_recommendations_project_status_idx").on(
      table.projectId,
      table.status,
    ),
    index("lifecycle_recommendations_organization_idx").on(
      table.organizationId,
    ),
  ],
);
