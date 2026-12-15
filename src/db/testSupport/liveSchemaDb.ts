import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { drizzle as drizzlePg } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
// Shared test harness for tests that need a REAL, migration-applied schema —
// no fakes. Return value is the namespace of the vi.mock("@/db") factory:
//
// - SQLite (default, CI): the actual drizzle SQLite migrations replayed into
//   an in-memory database.
// - Postgres (`LIFECYCLE_PG_TEST_URL=postgres://…` set): a disposable database
//   created on the same server, into which the actual drizzle-pg migrations
//   are applied; it is dropped by the exported teardown (call it in afterAll).
//   The provided URL only donates credentials/host — its own database is
//   never written. Destructive statements are limited to CREATE/DROP DATABASE
//   for a generated name that MUST match the reserved prefix below (asserted
//   before any DDL runs), so a mis-set env var can never point the suite at a
//   real database.
//
// The caller must still mock "cloudflare:workers" with the matching provider:
// { DATABASE_PROVIDER: "postgres" } for the Postgres leg, {} for SQLite —
// production repositories import their tables from "@/db/schema", whose
// runtime VALUES switch by provider (src/db/schema.ts), and simulating that
// is what makes each leg match production exactly.
const PG_TEST_DB_PREFIX = "openseo_lifecycle_pg_test_";
function splitStatements(content: string): string[] {
  return content
    .split("--> statement-breakpoint")
    .map((part) => part.trim())
    .filter((statement) => statement.length > 0);
}
type LiveSchemaDb = {
  db: unknown;
  withPgClient: (
    run: (scoped: unknown) => Promise<unknown>,
  ) => Promise<unknown>;
  /** The partial unique index DDL captured after migrations (setup evidence). */
  __partialIndexDdl: string;
  /** The disposable database's generated name ("" on the SQLite leg). */
  __testDatabaseName: string;
  /** Drops the disposable Postgres database (no-op on the SQLite leg). */
  __teardownTestDatabase?: () => Promise<void>;
};
/** Type-guard for the mocked "@/db" namespace (the vi.mock factory returns
 *  LiveSchemaDb, but the static module type is the real "@/db" — access the
 *  test-only exports through this predicate, never through casts). */
export function isLiveSchemaDb(value: unknown): value is LiveSchemaDb {
  return (
    typeof value === "object" &&
    value !== null &&
    "__partialIndexDdl" in value &&
    "__testDatabaseName" in value &&
    "__teardownTestDatabase" in value
  );
}

export async function createLiveSchemaDb(): Promise<LiveSchemaDb> {
  const pgUrl = process.env.LIFECYCLE_PG_TEST_URL;
  if (pgUrl) {
    const testDbName =
      PG_TEST_DB_PREFIX + crypto.randomUUID().replaceAll("-", "").slice(0, 12);
    if (
      !new RegExp(`^${PG_TEST_DB_PREFIX}[0-9a-f]{12}$`).test(testDbName) ||
      testDbName === new URL(pgUrl).pathname.replace(/^\//, "")
    ) {
      throw new Error(
        `Refusing Postgres test setup: generated database name "${testDbName}" failed the reserved-prefix guard.`,
      );
    }
    const adminUrl = new URL(pgUrl);
    adminUrl.pathname = "/postgres";
    const adminSql = postgres(adminUrl.toString(), { max: 1 });
    await adminSql.unsafe(`create database "${testDbName}"`);
    const testUrl = new URL(pgUrl);
    testUrl.pathname = `/${testDbName}`;
    const sql = postgres(testUrl.toString(), { max: 1 });

    const dropDatabase = async () => {
      await sql.end();
      await adminSql.unsafe(`drop database if exists "${testDbName}"`);
      await adminSql.end();
    };

    let pgIndexDdl = "";
    try {
      // Test seam only (LIFECYCLE_PG_MIGRATIONS_DIR): lets the leak-guard test
      // point the setup at a broken migrations directory. Production/test
      // runs never set it and get the real drizzle-pg migrations.
      const pgMigrationsDir =
        process.env.LIFECYCLE_PG_MIGRATIONS_DIR ??
        fileURLToPath(new URL("../../../drizzle-pg", import.meta.url));
      for (const name of readdirSync(pgMigrationsDir).toSorted()) {
        if (!name.endsWith(".sql")) continue;
        for (const statement of splitStatements(
          readFileSync(join(pgMigrationsDir, name), "utf8"),
        )) {
          await sql.unsafe(statement);
        }
      }
      // Setup self-check: the partial unique index the conflict clause relies
      // on must exist exactly as migrated, before any assertion runs.
      const [pgIndexRow] = await sql.unsafe(
        "select indexdef from pg_indexes where indexname = 'lifecycle_recommendations_open_unique_idx'",
      );
      pgIndexDdl = String(pgIndexRow?.indexdef ?? "");
      if (!pgIndexDdl.includes("pending_approval")) {
        throw new Error(
          `Postgres test setup failed: partial unique index missing after migration (${pgIndexDdl || "no row"})`,
        );
      }
    } catch (setupError) {
      // The disposable database must not outlive a failed setup — drop it
      // immediately and surface the original failure, tagged with the name so
      // leak-guard tests can prove the exact database is gone.
      await dropDatabase();
      const failure =
        setupError instanceof Error
          ? setupError
          : new Error(String(setupError));
      throw Object.assign(failure, { testDatabaseName: testDbName });
    }

    const testDb = drizzlePg(sql);
    return {
      db: testDb,
      withPgClient: (run) => run(testDb),
      __partialIndexDdl: pgIndexDdl,
      __testDatabaseName: testDbName,
      __teardownTestDatabase: dropDatabase,
    };
  }
  const migrationsDir = fileURLToPath(
    new URL("../../../drizzle", import.meta.url),
  );
  const client = createClient({ url: ":memory:" });
  for (const name of readdirSync(migrationsDir).toSorted()) {
    if (!name.endsWith(".sql")) continue;
    for (const statement of splitStatements(
      readFileSync(join(migrationsDir, name), "utf8"),
    )) {
      await client.execute(statement);
    }
  }
  // Same self-check on the SQLite leg (libsql rows come back as objects).
  const sqliteIndex = await client.execute(
    "select sql from sqlite_master where type = 'index' and name = 'lifecycle_recommendations_open_unique_idx'",
  );
  const firstRow: unknown = sqliteIndex.rows[0];
  let sqliteIndexSql = "";
  if (
    firstRow !== null &&
    typeof firstRow === "object" &&
    "sql" in firstRow &&
    typeof firstRow.sql === "string"
  ) {
    sqliteIndexSql = firstRow.sql;
  }
  if (!sqliteIndexSql.includes("pending_approval")) {
    throw new Error(
      `SQLite test setup failed: partial unique index missing after migration (${sqliteIndexSql || "no row"})`,
    );
  }
  const testDb = drizzle(client);
  return {
    db: testDb,
    withPgClient: (run) => run(testDb),
    __partialIndexDdl: sqliteIndexSql,
    __testDatabaseName: "",
    // SQLite never creates a disposable database, so teardown is a real
    // no-op (present as a key — vitest's mock proxy throws on access to a
    // MISSING export key — and callable like the Postgres one).
    __teardownTestDatabase: async () => {},
  };
}
