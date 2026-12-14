import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import postgres from "postgres";
import { describe, expect, it } from "vitest";
import { createLiveSchemaDb, isLiveSchemaDb } from "./liveSchemaDb";

const pgUrl = process.env.LIFECYCLE_PG_TEST_URL;

/** Does a database with this exact name exist on the server? Concurrency-safe:
 *  other suite files run their own disposable databases in parallel. */
async function databaseExists(name: string): Promise<boolean> {
  if (!pgUrl) return false;
  const adminUrl = new URL(pgUrl);
  adminUrl.pathname = "/postgres";
  const sql = postgres(adminUrl.toString(), { max: 1 });
  try {
    const rows = await sql.unsafe(
      "select 1 from pg_database where datname = $1",
      [name],
    );
    return rows.length > 0;
  } finally {
    await sql.end();
  }
}

describe("liveSchemaDb harness", () => {
  it("hands out a migrated schema and a no-op teardown on SQLite", async () => {
    const harness = await createLiveSchemaDb();
    expect(isLiveSchemaDb(harness)).toBe(true);
    expect(harness.__partialIndexDdl).toContain(
      "lifecycle_recommendations_open_unique_idx",
    );
    expect(harness.__partialIndexDdl).toContain("pending_approval");
    // SQLite teardown must exist and not throw (it is a no-op).
    expect(typeof harness.__teardownTestDatabase).toBe("function");
    await harness.__teardownTestDatabase?.();
  });

  it.runIf(Boolean(pgUrl))(
    "exposes a teardown that drops the disposable Postgres database",
    async () => {
      const harness = await createLiveSchemaDb();
      expect(harness.__testDatabaseName).toMatch(
        /^openseo_lifecycle_pg_test_[0-9a-f]{12}$/,
      );
      // The generated database exists while the harness is live…
      expect(await databaseExists(harness.__testDatabaseName)).toBe(true);
      // …and teardown drops exactly that one.
      await harness.__teardownTestDatabase?.();
      expect(await databaseExists(harness.__testDatabaseName)).toBe(false);
    },
  );

  it.runIf(Boolean(pgUrl))(
    "drops the disposable database when setup fails mid-migration",
    async () => {
      // Broken migrations directory: the first statement fails, which used to
      // leak the created database because cleanup only ran on the happy path.
      const brokenDir = await mkdtemp(join(tmpdir(), "lifecycle-broken-mig-"));
      await writeFile(
        join(brokenDir, "0000_broken.sql"),
        "select * from table_that_does_not_exist;",
      );
      const previousDir = process.env.LIFECYCLE_PG_MIGRATIONS_DIR;
      process.env.LIFECYCLE_PG_MIGRATIONS_DIR = brokenDir;
      try {
        const failure = await createLiveSchemaDb().then(
          () => null,
          (error: Error & { testDatabaseName?: string }) => error,
        );
        expect(failure).toBeInstanceOf(Error);
        // No leak: the exact created database is gone again.
        const leakedName = failure?.testDatabaseName ?? "";
        expect(leakedName).toMatch(/^openseo_lifecycle_pg_test_[0-9a-f]{12}$/);
        expect(await databaseExists(leakedName)).toBe(false);
      } finally {
        if (previousDir === undefined) {
          delete process.env.LIFECYCLE_PG_MIGRATIONS_DIR;
        } else {
          process.env.LIFECYCLE_PG_MIGRATIONS_DIR = previousDir;
        }
      }
    },
  );
});
