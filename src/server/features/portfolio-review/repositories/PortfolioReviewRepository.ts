import { and, desc, eq, isNull, lte } from "drizzle-orm";
import { db } from "@/db";
import {
  portfolioReviewRuns,
  portfolioReviewSchedules,
  projects,
} from "@/db/schema";
import type {
  PortfolioCadence,
  ScheduledCadence,
} from "@/shared/portfolio-review";
import { defaultDueAt } from "@/shared/portfolio-review";

type PortfolioReviewSchedule = typeof portfolioReviewSchedules.$inferSelect;
type PortfolioReviewRun = typeof portfolioReviewRuns.$inferSelect;

async function listSchedulesForProject(
  projectId: string,
): Promise<PortfolioReviewSchedule[]> {
  return db
    .select()
    .from(portfolioReviewSchedules)
    .where(eq(portfolioReviewSchedules.projectId, projectId));
}

async function listSchedulesForOrganization(
  organizationId: string,
): Promise<PortfolioReviewSchedule[]> {
  return db
    .select()
    .from(portfolioReviewSchedules)
    .where(eq(portfolioReviewSchedules.organizationId, organizationId));
}

async function getSchedule(
  projectId: string,
  cadence: ScheduledCadence,
): Promise<PortfolioReviewSchedule | null> {
  const rows = await db
    .select()
    .from(portfolioReviewSchedules)
    .where(
      and(
        eq(portfolioReviewSchedules.projectId, projectId),
        eq(portfolioReviewSchedules.cadence, cadence),
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}

async function upsertSchedule(input: {
  projectId: string;
  organizationId: string;
  cadence: ScheduledCadence;
  enabled: boolean;
  /** Explicit due date; null keeps an existing date or defaults a new row. */
  dueAt: string | null;
}): Promise<PortfolioReviewSchedule> {
  const existing = await getSchedule(input.projectId, input.cadence);
  const insertDueAt =
    input.dueAt ??
    existing?.dueAt ??
    defaultDueAt(input.cadence, new Date().toISOString());
  const [row] = await db
    .insert(portfolioReviewSchedules)
    .values({
      id: crypto.randomUUID(),
      projectId: input.projectId,
      organizationId: input.organizationId,
      cadence: input.cadence,
      enabled: input.enabled,
      dueAt: insertDueAt,
    })
    .onConflictDoUpdate({
      target: [
        portfolioReviewSchedules.projectId,
        portfolioReviewSchedules.cadence,
      ],
      set: {
        enabled: input.enabled,
        ...(input.dueAt ? { dueAt: input.dueAt } : {}),
        updatedAt: new Date().toISOString(),
      },
    })
    .returning();
  if (!row) {
    throw new Error("Failed to upsert portfolio_review_schedule");
  }
  return row;
}

async function dueSchedules(
  nowIso: string,
): Promise<Array<PortfolioReviewSchedule & { projectDomain: string | null }>> {
  const rows = await db
    .select({
      schedule: portfolioReviewSchedules,
      projectDomain: projects.domain,
    })
    .from(portfolioReviewSchedules)
    .innerJoin(projects, eq(projects.id, portfolioReviewSchedules.projectId))
    .where(
      and(
        eq(portfolioReviewSchedules.enabled, true),
        lte(portfolioReviewSchedules.dueAt, nowIso),
        // Archived projects leave the review program until restored.
        isNull(projects.archivedAt),
      ),
    );
  return rows.map(({ schedule, projectDomain }) => ({
    ...schedule,
    projectDomain,
  }));
}

/** Active (non-archived) projects with NO schedule rows yet — the cron arms
 *  these with the standard cadences so the recurring review is on by default. */
async function projectsMissingSchedules(): Promise<
  Array<{ id: string; organizationId: string }>
> {
  const rows = await db
    .select({ id: projects.id, organizationId: projects.organizationId })
    .from(projects)
    .leftJoin(
      portfolioReviewSchedules,
      eq(portfolioReviewSchedules.projectId, projects.id),
    )
    .where(
      and(isNull(projects.archivedAt), isNull(portfolioReviewSchedules.id)),
    );
  // One row per project (projects can't lose the join twice); dedupe anyway.
  const seen = new Set<string>();
  const out: Array<{ id: string; organizationId: string }> = [];
  for (const row of rows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    out.push(row);
  }
  return out;
}

async function advanceSchedule(input: {
  id: string;
  projectId: string;
  cadence: ScheduledCadence;
  nextDueAt: string;
  lastRunAt: string;
}): Promise<void> {
  await db
    .update(portfolioReviewSchedules)
    .set({
      dueAt: input.nextDueAt,
      lastRunAt: input.lastRunAt,
      updatedAt: input.lastRunAt,
    })
    .where(
      and(
        eq(portfolioReviewSchedules.id, input.id),
        eq(portfolioReviewSchedules.projectId, input.projectId),
      ),
    );
}

async function startRun(input: {
  projectId: string;
  organizationId: string;
  cadence: PortfolioCadence;
  trigger: "cron" | "telegram" | "manual" | "mcp";
  triggeredBy: string;
}): Promise<PortfolioReviewRun> {
  const [row] = await db
    .insert(portfolioReviewRuns)
    .values({
      id: crypto.randomUUID(),
      projectId: input.projectId,
      organizationId: input.organizationId,
      cadence: input.cadence,
      trigger: input.trigger,
      triggeredBy: input.triggeredBy,
      status: "running",
    })
    .returning();
  if (!row) throw new Error("Failed to create portfolio_review_run");
  return row;
}

/** Persist the FULL payload (success or partial) plus the full error payload
 *  when the run failed. Both land in the same row so every run is auditable. */
async function completeRun(input: {
  id: string;
  status: "completed" | "failed";
  payload: unknown;
  error: unknown;
  durationMs?: number;
}): Promise<void> {
  const completedAt = new Date().toISOString();
  await db
    .update(portfolioReviewRuns)
    .set({
      status: input.status,
      completedAt,
      durationMs: input.durationMs ?? null,
      payloadJson: JSON.stringify(input.payload ?? {}),
      errorJson: input.error === null ? null : serializeError(input.error),
      errorMessage: input.error === null ? null : errorToMessage(input.error),
    })
    .where(eq(portfolioReviewRuns.id, input.id));
}

/** JSON.stringify(Error) is "{}" — message/stack/cause are non-enumerable.
 *  The audit record needs the real error payload, so Error instances are
 *  flattened explicitly (name/message/stack/cause preserved), the CAUSE CHAIN
 *  is serialized recursively (a nested Error cause would otherwise stringify
 *  as "{}"), and AggregateError's errors array is expanded.
 *
 *  Cycles are tracked with the ACTIVE RECURSION STACK, not a global seen set:
 *  a cause may safely appear twice as SIBLINGS (e.g. the same Error twice in
 *  AggregateError.errors — a DAG, serialized in full) while a value that
 *  contains ITSELF is marked "[Circular]" instead of letting JSON.stringify
 *  throw and lose the whole audit record. */
function serializeError(error: unknown): string {
  return JSON.stringify(serializeErrorValue(error, new Set()));
}

function serializeErrorValue(error: unknown, stack: Set<object>): unknown {
  if (error instanceof Error) {
    if (stack.has(error)) {
      return {
        name: error.name,
        message: error.message,
        note: "[Circular cause chain]",
      };
    }
    stack.add(error);
    const out: Record<string, unknown> = {
      name: error.name,
      message: error.message,
      stack: error.stack,
    };
    if (error.cause !== undefined) {
      out.cause = serializeErrorValue(error.cause, stack);
    }
    if ("errors" in error && Array.isArray(error.errors)) {
      out.errors = error.errors.map((nested) =>
        serializeErrorValue(nested, stack),
      );
    }
    stack.delete(error);
    return out;
  }
  if (error === null || typeof error !== "object") return error;
  // Plain objects and arrays inside the chain: walk them so a CYCLE cannot
  // make JSON.stringify throw (which would lose the entire audit record).
  // Dates keep their JSON form; anything on the stack marks "[Circular]".
  if (stack.has(error)) return "[Circular]";
  if (error instanceof Date) return error;
  stack.add(error);
  const walked: unknown = Array.isArray(error)
    ? error.map((item) => serializeErrorValue(item, stack))
    : Object.fromEntries(
        Object.entries(error).map(([key, value]) => [
          key,
          serializeErrorValue(value, stack),
        ]),
      );
  stack.delete(error);
  return walked;
}

async function listRuns(
  projectId: string,
  limit: number,
): Promise<PortfolioReviewRun[]> {
  return db
    .select()
    .from(portfolioReviewRuns)
    .where(eq(portfolioReviewRuns.projectId, projectId))
    .orderBy(desc(portfolioReviewRuns.startedAt))
    .limit(limit);
}

async function getRun(
  projectId: string,
  runId: string,
): Promise<PortfolioReviewRun | null> {
  const rows = await db
    .select()
    .from(portfolioReviewRuns)
    .where(
      and(
        eq(portfolioReviewRuns.id, runId),
        eq(portfolioReviewRuns.projectId, projectId),
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}

function errorToMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export const PortfolioReviewRepository = {
  listSchedulesForProject,
  listSchedulesForOrganization,
  getSchedule,
  upsertSchedule,
  dueSchedules,
  projectsMissingSchedules,
  advanceSchedule,
  startRun,
  completeRun,
  listRuns,
  getRun,
};
