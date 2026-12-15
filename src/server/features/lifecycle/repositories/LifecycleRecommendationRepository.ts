import { and, desc, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { lifecycleRecommendations } from "@/db/schema";
import type {
  LifecycleDestructiveAction,
  LifecycleRecommendationStatus,
  LifecycleVerdict,
} from "@/shared/lifecycle";

export type LifecycleRecommendationRow =
  typeof lifecycleRecommendations.$inferSelect;

/** Create the open (pending) recommendation for a URL/verdict if none exists
 *  yet. Returns false when an identical pending recommendation is already
 *  open (the partial unique index makes regeneration idempotent). */
async function insertPending(input: {
  projectId: string;
  organizationId: string;
  url: string;
  verdict: LifecycleVerdict;
  requiresApproval: boolean;
  destructiveAction: LifecycleDestructiveAction;
  proposedAction: string | null;
  signals: unknown;
  runId: string | null;
}): Promise<boolean> {
  const [row] = await db
    .insert(lifecycleRecommendations)
    .values({
      id: crypto.randomUUID(),
      projectId: input.projectId,
      organizationId: input.organizationId,
      url: input.url,
      verdict: input.verdict,
      requiresApproval: input.requiresApproval,
      destructiveAction: input.destructiveAction,
      proposedAction: input.proposedAction,
      signalsJson: JSON.stringify(input.signals),
      runId: input.runId,
      status: "pending_approval",
    })
    // The partial unique index (status = 'pending_approval') is the arbiter.
    // Bare DO NOTHING, deliberately WITHOUT a conflict target: a targeted
    // clause cannot match a partial unique index unless it repeats its WHERE
    // predicate (SQLite rejects the statement at prepare time; Postgres
    // cannot infer a partial index from the columns alone). The only other
    // unique constraint is the uuid primary key, so DO NOTHING catches
    // exactly the open-recommendation conflict — same behavior on D1 and
    // Postgres.
    .onConflictDoNothing()
    .returning({ id: lifecycleRecommendations.id });
  return Boolean(row);
}

async function listByProject(
  projectId: string,
  options: {
    status?: LifecycleRecommendationStatus;
    limit?: number;
  } = {},
): Promise<LifecycleRecommendationRow[]> {
  return db
    .select()
    .from(lifecycleRecommendations)
    .where(
      options.status
        ? and(
            eq(lifecycleRecommendations.projectId, projectId),
            eq(lifecycleRecommendations.status, options.status),
          )
        : eq(lifecycleRecommendations.projectId, projectId),
    )
    .orderBy(desc(lifecycleRecommendations.createdAt))
    .limit(options.limit ?? 200);
}

/** Record a human decision. Only a pending recommendation can transition;
 *  approval means "a human signed off" — nothing is executed anywhere. */
async function decide(input: {
  id: string;
  projectId: string;
  userId: string;
  decision: "approved" | "rejected" | "dismissed";
  note: string | null;
}): Promise<LifecycleRecommendationRow | null> {
  const [row] = await db
    .update(lifecycleRecommendations)
    .set({
      status: input.decision,
      decidedByUserId: input.userId,
      decidedAt: new Date().toISOString(),
      decisionNote: input.note,
      updatedAt: new Date().toISOString(),
    })
    .where(
      and(
        eq(lifecycleRecommendations.id, input.id),
        eq(lifecycleRecommendations.projectId, input.projectId),
        eq(lifecycleRecommendations.status, "pending_approval"),
      ),
    )
    .returning();
  return row ?? null;
}

async function countsByStatus(
  projectId: string,
): Promise<Record<LifecycleRecommendationStatus, number>> {
  const rows = await db
    .select({
      status: lifecycleRecommendations.status,
      count: sql<number>`count(*)`,
    })
    .from(lifecycleRecommendations)
    .where(eq(lifecycleRecommendations.projectId, projectId))
    .groupBy(lifecycleRecommendations.status);
  const counts = {
    pending_approval: 0,
    approved: 0,
    rejected: 0,
    dismissed: 0,
  };
  for (const row of rows) {
    counts[row.status] = row.count;
  }
  return counts;
}

export const LifecycleRecommendationRepository = {
  insertPending,
  listByProject,
  decide,
  countsByStatus,
};
