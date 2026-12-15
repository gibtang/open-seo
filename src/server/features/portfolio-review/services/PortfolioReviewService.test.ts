import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/db";
import { isLiveSchemaDb } from "@/db/testSupport/liveSchemaDb";
import { organization, portfolioReviewRuns, projects } from "@/db/schema";

vi.mock("cloudflare:workers", () => ({
  env: process.env.LIFECYCLE_PG_TEST_URL
    ? { DATABASE_PROVIDER: "postgres" }
    : {},
}));

// vi.mock is hoisted above the static imports, so the harness must be loaded
// inside the factory (static import there would hit a TDZ reference).
vi.mock("@/db", async () => {
  const { createLiveSchemaDb } = await import("@/db/testSupport/liveSchemaDb");
  return createLiveSchemaDb();
});

// Deterministic lifecycle input: the service under test must persist whatever
// the lifecycle pass produced (or threw) — no network, no GA4/GSC clients.
vi.mock("@/server/features/lifecycle/services/LifecycleService", () => ({
  LifecycleService: { generate: vi.fn() },
}));

import type { LifecycleGenerationResult } from "@/server/features/lifecycle/services/lifecycleFacts";
import { PortfolioReviewRepository } from "../repositories/PortfolioReviewRepository";
import { PortfolioReviewService } from "./PortfolioReviewService";
import { LifecycleService } from "@/server/features/lifecycle/services/LifecycleService";

/* oxlint-disable-next-line typescript-eslint/unbound-method -- LifecycleService.generate never uses `this`; vi.mocked replaces the implementation */
const generateMock = vi.mocked(LifecycleService.generate);
// Drop the disposable Postgres database created by the "@/db" mock factory
// above (no-op on the SQLite leg). Loud failure on purpose: a leftover test
// database must be visible, not silently leak.
afterAll(async () => {
  const mocked: unknown = await import("@/db");
  if (!isLiveSchemaDb(mocked)) {
    throw new Error(
      'the "@/db" mock does not provide the live-schema harness namespace',
    );
  }
  await mocked.__teardownTestDatabase?.();
});

/** Minimal valid lifecycle output for gating tests. */
function emptyLifecycleResult(): LifecycleGenerationResult {
  return {
    evaluated: 0,
    verdictCounts: {},
    insertedRecommendations: 0,
    sources: {
      crawl: { available: true, detail: null },
      gsc: { available: false, detail: "unverified" },
      ga4: { available: false, detail: "unverified" },
    },
    ga4Annual: null,
    verdicts: [],
  };
}

/** Parse a stored JSON payload column into an object, loudly. */
function storedRecord(columnValue: string | null | undefined, what: string) {
  const parsed: unknown = JSON.parse(columnValue ?? "{}");
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`stored ${what} is not an object`);
  }
  const record: Record<string, unknown> = {};
  Object.assign(record, parsed);
  return record;
}

/** Deferred for gating an in-flight promise in tests. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

let organizationId: string;
let projectId: string;

beforeEach(async () => {
  organizationId = `org-${crypto.randomUUID()}`;
  projectId = `proj-${crypto.randomUUID()}`;
  // The tables from "@/db/schema" resolve to the active provider's dialect at
  // runtime (see the provider switch in src/db/schema.ts), so the same ORM
  // seed works for both backends exactly as it does in production.
  await db.insert(organization).values({
    id: organizationId,
    name: "Test Org",
    slug: organizationId,
    createdAt: new Date(),
  });
  await db.insert(projects).values({
    id: projectId,
    organizationId,
    name: "Test Project",
  });
  generateMock.mockReset();
});

/** Read one run row straight from the database (the audit record). */
async function runRow(id: string) {
  const [row] = await db
    .select()
    .from(portfolioReviewRuns)
    .where(eq(portfolioReviewRuns.id, id))
    .limit(1);
  return row;
}

describe("PortfolioReviewService.runForProject — run audit records (live schema)", () => {
  it("persists a completed run: id, timestamps, status, and the FULL payload verbatim", async () => {
    generateMock.mockResolvedValueOnce({
      evaluated: 3,
      verdictCounts: { KEEP: 2, PRUNE: 1 },
      insertedRecommendations: 1,
      sources: {
        crawl: { available: true, detail: null },
        gsc: { available: true, detail: null },
        ga4: {
          available: false,
          detail: "Google Analytics is not connected — GA4 data unverified.",
        },
      },
      ga4Annual: {
        available: false,
        detail: "Google Analytics is not connected — GA4 data unverified.",
        urlCount: 0,
        rows: [],
      },
      verdicts: [],
    });

    const run = await PortfolioReviewService.runForProject({
      projectId,
      organizationId,
      cadence: "quarterly",
      trigger: "cron",
      triggeredBy: "system",
    });

    expect(run.status).toBe("completed");
    expect(run.errorMessage).toBeNull();

    const row = await runRow(run.id);
    // The audit record: run id (same one returned), timestamps, status.
    expect(row).toBeDefined();
    expect(row?.id).toBe(run.id);
    expect(row?.projectId).toBe(projectId);
    expect(row?.organizationId).toBe(organizationId);
    expect(row?.cadence).toBe("quarterly");
    expect(row?.trigger).toBe("cron");
    expect(row?.triggeredBy).toBe("system");
    expect(row?.status).toBe("completed");
    expect(typeof row?.startedAt).toBe("string");
    expect(row?.startedAt.length).toBeGreaterThan(0);
    expect(typeof row?.completedAt).toBe("string");
    expect(typeof row?.durationMs).toBe("number");

    // The FULL result payload is stored verbatim — deep-equal to what the
    // caller received, including per-source availability marks.
    const payload = storedRecord(row?.payloadJson, "payload");
    expect(payload).toEqual(run.payload);
    expect(payload).toMatchObject({
      cadence: "quarterly",
      trigger: "cron",
      triggeredBy: "system",
      generatesVerdicts: true,
      evaluatedUrls: 3,
      verdictCounts: { KEEP: 2, PRUNE: 1 },
      insertedRecommendations: 1,
      sources: {
        crawl: { available: true },
        ga4: {
          available: false,
          detail: "Google Analytics is not connected — GA4 data unverified.",
        },
      },
      ga4Annual: { available: false },
    });

    // No failure on a completed run.
    expect(row?.errorJson).toBeNull();
    expect(row?.errorMessage).toBeNull();
  });

  it("persists a FAILED run: status, error message, serialized error payload, and the partial payload", async () => {
    generateMock.mockRejectedValueOnce(
      Object.assign(new Error("GA4 API quota exceeded for project"), {
        cause: "rate_limit",
      }),
    );

    const run = await PortfolioReviewService.runForProject({
      projectId,
      organizationId,
      cadence: "monthly",
      trigger: "telegram",
      triggeredBy: "telegram",
    });

    expect(run.status).toBe("failed");
    expect(run.errorMessage).toBe("GA4 API quota exceeded for project");

    const row = await runRow(run.id);
    expect(row).toBeDefined();
    expect(row?.status).toBe("failed");
    expect(row?.errorMessage).toBe("GA4 API quota exceeded for project");

    // The error payload is machine-readable and complete: name, message,
    // stack, and the cause — JSON.stringify(new Error(...)) alone would be
    // "{}" and useless for auditing.
    const storedError = storedRecord(row?.errorJson, "error");
    expect(storedError.name).toBe("Error");
    expect(storedError.message).toBe("GA4 API quota exceeded for project");
    expect(typeof storedError.stack).toBe("string");
    expect(String(storedError.stack)).toContain("GA4 API quota exceeded");
    expect(storedError.cause).toBe("rate_limit");

    // Even a failed run keeps its audit trail: identifying fields and the
    // partial payload survive (durationMs measured, sources empty — the pass
    // never completed), stored verbatim against the returned payload.
    expect(row?.startedAt.length).toBeGreaterThan(0);
    expect(typeof row?.completedAt).toBe("string");
    const payload = storedRecord(row?.payloadJson, "payload");
    expect(payload).toEqual(run.payload);
    expect(payload).toMatchObject({
      cadence: "monthly",
      trigger: "telegram",
      triggeredBy: "telegram",
      generatesVerdicts: false,
      sources: {},
    });
    expect(typeof payload.durationMs).toBe("number");
    // The verdict stage never ran, so no verdict output was fabricated.
    expect(payload.verdictCounts).toBeUndefined();
  });

  it("serializes NESTED Error causes recursively into the audit record", async () => {
    // A nested Error cause previously hit JSON.stringify's "{}" trap twice:
    // once for the top-level Error, once again for the nested cause.
    const inner = new Error("inner migration blew up");
    const outer = new Error("portfolio review crashed", { cause: inner });
    generateMock.mockRejectedValueOnce(outer);

    const run = await PortfolioReviewService.runForProject({
      projectId,
      organizationId,
      cadence: "quarterly",
      trigger: "cron",
      triggeredBy: "system",
    });

    expect(run.status).toBe("failed");
    expect(run.errorMessage).toBe("portfolio review crashed");
    const row = await runRow(run.id);
    const storedError = storedRecord(row?.errorJson, "error");
    expect(storedError.message).toBe("portfolio review crashed");
    const nestedCause: unknown = storedError.cause;
    expect(nestedCause).toMatchObject({
      name: "Error",
      message: "inner migration blew up",
    });
    expect(
      typeof nestedCause === "object" &&
        nestedCause !== null &&
        "stack" in nestedCause,
    ).toBe(true);

    // A pathological circular cause chain must not hang or throw…
    const circular = new Error("circular");
    Object.assign(circular, { cause: circular });
    generateMock.mockRejectedValueOnce(circular);
    const circularRun = await PortfolioReviewService.runForProject({
      projectId,
      organizationId,
      cadence: "quarterly",
      trigger: "cron",
      triggeredBy: "system",
    });
    expect(circularRun.status).toBe("failed");
    // …and the audit row still records the failure with a marked cycle.
    const circularRow = await runRow(circularRun.id);
    const circularError = storedRecord(circularRow?.errorJson, "error");
    expect(circularError.message).toBe("circular");
    expect(circularError.cause).toMatchObject({
      message: "circular",
      note: "[Circular cause chain]",
    });
  });

  it("completes the audit record for a CYCLIC plain-object cause", async () => {
    // A plain-object cause that contains itself used to make JSON.stringify
    // THROW inside completeRun — the run row then never left 'running' and
    // the audit record was lost entirely. It must instead complete with the
    // cycle marked.
    const cause: Record<string, unknown> = { detail: "retry loop" };
    cause.self = cause;
    generateMock.mockRejectedValueOnce(new Error("walk failed", { cause }));

    const run = await PortfolioReviewService.runForProject({
      projectId,
      organizationId,
      cadence: "quarterly",
      trigger: "cron",
      triggeredBy: "system",
    });
    expect(run.status).toBe("failed");
    const row = await runRow(run.id);
    expect(row?.status).toBe("failed");
    expect(typeof row?.completedAt).toBe("string");
    const nestedCause: unknown = storedRecord(row?.errorJson, "error").cause;
    expect(nestedCause).toEqual({ detail: "retry loop", self: "[Circular]" });

    // Same protection when the cyclic object IS the failure (non-Error).
    generateMock.mockRejectedValueOnce(cause);
    const direct = await PortfolioReviewService.runForProject({
      projectId,
      organizationId,
      cadence: "quarterly",
      trigger: "cron",
      triggeredBy: "system",
    });
    expect(direct.status).toBe("failed");
    const directRow = await runRow(direct.id);
    expect(typeof directRow?.completedAt).toBe("string");
    expect(storedRecord(directRow?.errorJson, "error")).toEqual({
      detail: "retry loop",
      self: "[Circular]",
    });
  });

  it("completes the audit record for a SELF-REFERENTIAL ARRAY cause", async () => {
    // Arrays walk the same recursion-stack path as objects: an array that
    // contains itself is marked "[Circular]" instead of making
    // JSON.stringify throw and stranding the run row mid-flight.
    const cause: unknown[] = ["retry", "payload"];
    cause.push(cause);
    generateMock.mockRejectedValueOnce(
      new Error("array cause failed", { cause }),
    );

    const run = await PortfolioReviewService.runForProject({
      projectId,
      organizationId,
      cadence: "quarterly",
      trigger: "cron",
      triggeredBy: "system",
    });
    expect(run.status).toBe("failed");
    expect(run.errorMessage).toBe("array cause failed");
    const row = await runRow(run.id);
    expect(row?.status).toBe("failed");
    expect(typeof row?.completedAt).toBe("string");
    const storedError = storedRecord(row?.errorJson, "error");
    expect(storedError.message).toBe("array cause failed");
    const nestedCause: unknown = storedError.cause;
    expect(nestedCause).toEqual(["retry", "payload", "[Circular]"]);

    // Same completion when the self-referential array IS the failure.
    generateMock.mockRejectedValueOnce(cause);
    const direct = await PortfolioReviewService.runForProject({
      projectId,
      organizationId,
      cadence: "quarterly",
      trigger: "cron",
      triggeredBy: "system",
    });
    expect(direct.status).toBe("failed");
    const directRow = await runRow(direct.id);
    expect(typeof directRow?.completedAt).toBe("string");
    // A non-Error failure stores its JSON form as-is — here an array — and
    // the cycle is still marked inside it.
    const directError: unknown = JSON.parse(directRow?.errorJson ?? "null");
    expect(directError).toEqual(["retry", "payload", "[Circular]"]);
  });

  it("serializes a REPEATED Error in AggregateError.errors without calling it circular", async () => {
    // The same Error twice is a DAG, not a cycle: both entries must keep
    // their full detail (the old global seen set mislabeled the second one).
    const shared = new Error("shared dependency outage");
    generateMock.mockRejectedValueOnce(
      new AggregateError([shared, shared], "multiple failures"),
    );

    const run = await PortfolioReviewService.runForProject({
      projectId,
      organizationId,
      cadence: "quarterly",
      trigger: "cron",
      triggeredBy: "system",
    });
    expect(run.status).toBe("failed");
    const row = await runRow(run.id);
    const storedError = storedRecord(row?.errorJson, "error");
    expect(storedError.message).toBe("multiple failures");
    const entries: unknown = storedError.errors;
    expect(Array.isArray(entries)).toBe(true);
    const list = Array.isArray(entries) ? entries : [];
    expect(list).toHaveLength(2);
    for (const entry of list) {
      expect(entry).toMatchObject({
        name: "Error",
        message: "shared dependency outage",
      });
      expect(entry).not.toMatchObject({ note: "[Circular cause chain]" });
    }
  });

  it("records a running row the moment the run starts, before completion", async () => {
    const { promise: generate, resolve: resolveGenerate } =
      deferred<LifecycleGenerationResult>();
    generateMock.mockReturnValueOnce(generate);

    const pending = PortfolioReviewService.runForProject({
      projectId,
      organizationId,
      cadence: "manual",
      trigger: "manual",
      triggeredBy: "test",
    });

    // The row exists while the work is in flight.
    await vi.waitFor(async () => {
      const rows = await db
        .select()
        .from(portfolioReviewRuns)
        .where(eq(portfolioReviewRuns.projectId, projectId));
      expect(rows).toHaveLength(1);
      expect(rows[0]?.status).toBe("running");
    });

    resolveGenerate(emptyLifecycleResult());
    await pending;
    const rows = await db
      .select()
      .from(portfolioReviewRuns)
      .where(eq(portfolioReviewRuns.projectId, projectId));
    expect(rows[0]?.status).toBe("completed");
  });

  it("keeps every run of the same project queryable through listRuns", async () => {
    generateMock
      .mockResolvedValueOnce(emptyLifecycleResult())
      .mockRejectedValueOnce(new Error("boom-2"));

    const first = await PortfolioReviewService.runForProject({
      projectId,
      organizationId,
      cadence: "monthly",
      trigger: "cron",
      triggeredBy: "system",
    });
    const second = await PortfolioReviewService.runForProject({
      projectId,
      organizationId,
      cadence: "monthly",
      trigger: "cron",
      triggeredBy: "system",
    });

    const runs = await PortfolioReviewRepository.listRuns(projectId, 10);
    expect(runs.map((r) => r.id).toSorted()).toStrictEqual(
      [first.id, second.id].toSorted(),
    );
    expect(runs.find((r) => r.id === first.id)?.status).toBe("completed");
    expect(runs.find((r) => r.id === second.id)?.status).toBe("failed");
    expect(runs.find((r) => r.id === second.id)?.errorMessage).toBe("boom-2");
  });

  it("advances the schedule and stamps lastRunAt (the cron's pre-retry-storm semantics)", async () => {
    const schedule = await PortfolioReviewRepository.upsertSchedule({
      projectId,
      organizationId,
      cadence: "monthly",
      enabled: true,
      dueAt: "2026-01-01T00:00:00.000Z",
    });

    await PortfolioReviewRepository.advanceSchedule({
      id: schedule.id,
      projectId,
      cadence: "monthly",
      nextDueAt: "2026-01-31T00:00:00.000Z",
      lastRunAt: "2026-01-02T12:00:00.000Z",
    });

    const updated = await PortfolioReviewRepository.getSchedule(
      projectId,
      "monthly",
    );
    expect(updated?.dueAt).toBe("2026-01-31T00:00:00.000Z");
    expect(updated?.lastRunAt).toBe("2026-01-02T12:00:00.000Z");
  });
});
