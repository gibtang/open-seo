import { and, eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/db";
import { lifecycleRecommendations, organization, projects } from "@/db/schema";
import { isLiveSchemaDb } from "@/db/testSupport/liveSchemaDb";
import { LifecycleRecommendationRepository } from "./LifecycleRecommendationRepository";

// Backend selection: the same suite runs against
// - SQLite (default, CI): the real drizzle migrations replayed in-memory, and
// - Postgres (LIFECYCLE_PG_TEST_URL=postgres://…): a live server, into which
//   the setup creates a disposable database, applies the real drizzle-pg
//   migrations, and tears the database down afterwards.
// The provider flag below is load-bearing: production repositories import
// their tables from "@/db/schema", whose runtime VALUES are the Postgres
// schema objects when DATABASE_PROVIDER=postgres (see src/db/schema.ts) —
// simulating that is what makes the Postgres leg match production exactly.
vi.mock("cloudflare:workers", () => ({
  env: process.env.LIFECYCLE_PG_TEST_URL
    ? { DATABASE_PROVIDER: "postgres" }
    : {},
}));

// The repository is written once for both backends against the partial unique
// index `lifecycle_recommendations_open_unique_idx` (project, url, verdict)
// WHERE status = 'pending_approval'. Conflict handling against a PARTIAL
// index is dialect-sensitive (a targeted clause must repeat the index's WHERE
// predicate or it matches no constraint), so these tests run against REAL
// migration-applied databases — no fakes:
//
// - Default (CI): replays the actual drizzle SQLite migrations into an
//   in-memory database.
// - `LIFECYCLE_PG_TEST_URL=postgres://…` set: runs the SAME suite against a
//   live Postgres with the actual drizzle-pg migrations applied. CI has no
//   Postgres service, so the Postgres leg runs wherever a server is
//   available (e.g. local/self-hosting verification).
// vi.mock is hoisted above the static imports, so the harness must be loaded
// inside the factory (static import there would hit a TDZ reference).
vi.mock("@/db", async () => {
  const { createLiveSchemaDb } = await import("@/db/testSupport/liveSchemaDb");
  return createLiveSchemaDb();
});

// Drop the disposable Postgres database created by the mock factory above
// (no-op on the SQLite leg). Loud failure on purpose: a leftover test database
// must be visible, not silently leak.
afterAll(async () => {
  const mocked: unknown = await import("@/db");
  if (!isLiveSchemaDb(mocked)) {
    throw new Error(
      'the "@/db" mock does not provide the live-schema harness namespace',
    );
  }
  await mocked.__teardownTestDatabase?.();
});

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
});

async function pendingRows(url: string, verdict: string) {
  const rows = await LifecycleRecommendationRepository.listByProject(
    projectId,
    { status: "pending_approval", limit: 100 },
  );
  return rows.filter((row) => row.url === url && row.verdict === verdict);
}

function insert(url: string, verdict: "MERGE" | "PRUNE" | "UPDATE") {
  return LifecycleRecommendationRepository.insertPending({
    projectId,
    organizationId,
    url,
    verdict,
    requiresApproval: verdict !== "UPDATE",
    destructiveAction:
      verdict === "MERGE" ? "merge" : verdict === "PRUNE" ? "delete" : "none",
    proposedAction: null,
    signals: { signals: [], dataAvailability: {} },
    runId: null,
  });
}

describe("LifecycleRecommendationRepository.insertPending (live schema)", () => {
  it("applies the real migrations and arms the partial unique index", async () => {
    const mocked: unknown = await import("@/db");
    if (!isLiveSchemaDb(mocked)) {
      throw new Error(
        'the "@/db" mock does not provide the live-schema harness namespace',
      );
    }
    expect(mocked.__partialIndexDdl).toContain(
      "lifecycle_recommendations_open_unique_idx",
    );
    expect(mocked.__partialIndexDdl).toContain("pending_approval");
  });

  it("inserts the first pending recommendation and stays idempotent on regeneration", async () => {
    const url = "https://example.com/merge-me";
    await expect(insert(url, "MERGE")).resolves.toBe(true);
    await expect(insert(url, "MERGE")).resolves.toBe(false);
    expect(await pendingRows(url, "MERGE")).toHaveLength(1);
  });

  it("keeps one pending slot per (url, verdict) pair", async () => {
    const url = "https://example.com/both";
    await expect(insert(url, "MERGE")).resolves.toBe(true);
    await expect(insert(url, "PRUNE")).resolves.toBe(true);
    await expect(insert(url, "MERGE")).resolves.toBe(false);
    expect(await pendingRows(url, "MERGE")).toHaveLength(1);
    expect(await pendingRows(url, "PRUNE")).toHaveLength(1);
  });

  it("persists the destructive action and approval requirement verbatim", async () => {
    const url = "https://example.com/prune-me";
    await insert(url, "PRUNE");
    const [row] = await pendingRows(url, "PRUNE");
    expect(row.requiresApproval).toBe(true);
    expect(row.destructiveAction).toBe("delete");
    expect(row.status).toBe("pending_approval");
  });

  it("only lets a pending recommendation transition, and frees its unique slot after a decision", async () => {
    const url = "https://example.com/decide-me";
    await insert(url, "MERGE");
    const [pending] = await pendingRows(url, "MERGE");

    // Double-decide safety: only the pending row transitions; the second call
    // must find nothing left to decide.
    const decided = await LifecycleRecommendationRepository.decide({
      id: pending.id,
      projectId,
      userId: "user-1",
      decision: "approved",
      note: "signed off",
    });
    expect(decided?.status).toBe("approved");
    await expect(
      LifecycleRecommendationRepository.decide({
        id: pending.id,
        projectId,
        userId: "user-1",
        decision: "approved",
        note: null,
      }),
    ).resolves.toBeNull();

    // The decided row keeps its approved status; a fresh pending
    // recommendation for the same url/verdict is allowed again (regeneration
    // after review).
    const remaining = await LifecycleRecommendationRepository.listByProject(
      projectId,
      { limit: 100 },
    );
    expect(remaining.filter((row) => row.id === pending.id)).toHaveLength(1);
    expect(remaining.find((row) => row.id === pending.id)?.status).toBe(
      "approved",
    );
    await expect(insert(url, "MERGE")).resolves.toBe(true);
    expect(await pendingRows(url, "MERGE")).toHaveLength(1);
  });

  it("scopes decisions to the recommendation's own project", async () => {
    const url = "https://example.com/other-project";
    await insert(url, "PRUNE");
    const [pending] = await pendingRows(url, "PRUNE");
    const [row] = await db
      .select()
      .from(lifecycleRecommendations)
      .where(
        and(
          eq(lifecycleRecommendations.id, pending.id),
          eq(lifecycleRecommendations.projectId, projectId),
        ),
      )
      .limit(1);
    expect(row).toBeDefined();
    await expect(
      LifecycleRecommendationRepository.decide({
        id: pending.id,
        projectId: `proj-${crypto.randomUUID()}`,
        userId: "user-1",
        decision: "rejected",
        note: null,
      }),
    ).resolves.toBeNull();
  });
});
