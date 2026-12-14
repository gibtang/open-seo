import {
  integer,
  sqliteTable,
  text,
  uniqueIndex,
  index,
} from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";
import { organization } from "./better-auth-schema";
import { projects } from "./app.schema";

// Lifecycle verdicts per URL (KEEP / UPDATE / MERGE / PRUNE / INVESTIGATE) with
// an explicit human-approval state. Nothing in the app ever executes a
// destructive action: approving only records that a human signed off on the
// recommendation; deletion, noindexing, merging, and redirecting stay manual.
export const lifecycleRecommendations = sqliteTable(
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
    // Destructive recommendations (PRUNE/MERGE) block on human approval; the
    // verdict engine can never mark these applied and no code path deletes,
    // noindexes, merges, or redirects anything.
    requiresApproval: integer("requires_approval", { mode: "boolean" })
      .notNull()
      .default(false),
    destructiveAction: text("destructive_action", {
      enum: ["none", "delete", "noindex", "merge", "redirect"],
    })
      .notNull()
      .default("none"),
    // Human-readable proposal, e.g. "Merge into /pricing (stronger page,
    // matching intent)" or "301 to the replacing guide only if genuinely
    // relevant; otherwise serve 404/410".
    proposedAction: text("proposed_action"),
    // Evidence: decay/cannibalisation signals, metric windows, and per-source
    // data availability ("unverified" for missing GSC/GA4 — never zero).
    signalsJson: text("signals_json").notNull().default("{}"),
    // Portfolio review run that produced this recommendation, when scheduled.
    runId: text("run_id"),
    status: text("status", {
      enum: ["pending_approval", "approved", "rejected", "dismissed"],
    })
      .notNull()
      .default("pending_approval"),
    decidedByUserId: text("decided_by_user_id"),
    decidedAt: text("decided_at"),
    decisionNote: text("decision_note"),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(current_timestamp)`),
    updatedAt: text("updated_at")
      .notNull()
      .default(sql`(current_timestamp)`),
  },
  (table) => [
    // At most one open recommendation per (project, url, verdict); regenerating
    // identical verdicts is a no-op instead of piling up duplicates.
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
