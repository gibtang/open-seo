import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { urlInventory } from "@/db/schema";

export type InventoryRow = typeof urlInventory.$inferSelect;

export type InventoryUpsertPage = {
  url: string;
  title: string | null;
  statusCode: number | null;
  fetchClass: "ok" | "blocked" | "error" | null;
  isIndexable: boolean | null;
  canonicalUrl: string | null;
  wordCount: number | null;
  internalLinkCount: number | null;
  crawlDepth: number | null;
  inSitemap: boolean | null;
  contentHash: string | null;
  publishedAt: string | null;
  lastModifiedAt: string | null;
  sitemapLastmod: string | null;
};

/** D1/Postgres parameter caps: chunk every IN list and batch insert. */
const CHUNK_SIZE = 100;

async function chunkedSelectExisting(
  projectId: string,
  urls: string[],
): Promise<Map<string, InventoryRow>> {
  const existing = new Map<string, InventoryRow>();
  for (let i = 0; i < urls.length; i += CHUNK_SIZE) {
    const rows = await db
      .select()
      .from(urlInventory)
      .where(
        and(
          eq(urlInventory.projectId, projectId),
          inArray(
            urlInventory.url,
            urls.slice(i, i + CHUNK_SIZE),
          ),
        ),
      );
    for (const row of rows) existing.set(row.url, row);
  }
  return existing;
}

/** Upsert one audit's crawled pages into the inventory. Crawl-sourced columns
 *  refresh; manual editorial fields (topic/intent/manual dates) survive. The
 *  publish-date source chain: page JSON-LD > sitemap lastmod > prior manual
 *  override > unverified. */
async function upsertFromAudit(input: {
  projectId: string;
  organizationId: string;
  auditId: string;
  pages: InventoryUpsertPage[];
}): Promise<void> {
  const { projectId, organizationId, auditId, pages } = input;
  if (pages.length === 0) return;

  const urls = pages.map((page) => page.url);
  const existing = await chunkedSelectExisting(projectId, urls);
  const nowIso = new Date().toISOString();

  for (let i = 0; i < pages.length; i += CHUNK_SIZE) {
    const chunk = pages.slice(i, i + CHUNK_SIZE);
    const values = chunk.map((page) => {
      const prior = existing.get(page.url);
      return {
        id: prior?.id ?? crypto.randomUUID(),
        projectId,
        organizationId,
        url: page.url,
        title: page.title,
        lastSeenAt: nowIso,
        lastAuditId: auditId,
        statusCode: page.statusCode,
        fetchClass: page.fetchClass,
        isIndexable: page.isIndexable,
        canonicalUrl: page.canonicalUrl,
        wordCount: page.wordCount,
        internalLinkCount: page.internalLinkCount,
        crawlDepth: page.crawlDepth,
        inSitemap: page.inSitemap,
        contentHash: page.contentHash,
        publishedAt: page.publishedAt ?? prior?.publishedAt ?? null,
        lastModifiedAt: page.lastModifiedAt ?? prior?.lastModifiedAt ?? null,
        sitemapLastmod: page.sitemapLastmod,
        publishDateSource: resolvePublishDateSource(page, prior),
        // topic/intent intentionally absent: manual fields survive upserts.
        updatedAt: nowIso,
      };
    });

    await db
      .insert(urlInventory)
      .values(values)
      .onConflictDoUpdate({
        target: [urlInventory.projectId, urlInventory.url],
        set: {
          title: sql`excluded.title`,
          lastSeenAt: sql`excluded.last_seen_at`,
          lastAuditId: sql`excluded.last_audit_id`,
          statusCode: sql`excluded.status_code`,
          fetchClass: sql`excluded.fetch_class`,
          isIndexable: sql`excluded.is_indexable`,
          canonicalUrl: sql`excluded.canonical_url`,
          wordCount: sql`excluded.word_count`,
          internalLinkCount: sql`excluded.internal_link_count`,
          crawlDepth: sql`excluded.crawl_depth`,
          inSitemap: sql`excluded.in_sitemap`,
          contentHash: sql`excluded.content_hash`,
          publishedAt: sql`excluded.published_at`,
          lastModifiedAt: sql`excluded.last_modified_at`,
          sitemapLastmod: sql`excluded.sitemap_lastmod`,
          publishDateSource: sql`excluded.publish_date_source`,
          updatedAt: sql`excluded.updated_at`,
        },
      });
  }
}

function resolvePublishDateSource(
  page: InventoryUpsertPage,
  prior: InventoryRow | undefined,
): "jsonld" | "sitemap" | "manual" | "unverified" {
  if (page.publishedAt) return "jsonld";
  if (page.sitemapLastmod) return "sitemap";
  if (prior?.publishDateSource === "manual") return "manual";
  return "unverified";
}

async function listForProject(
  projectId: string,
  options: { limit: number; offset: number } = { limit: 500, offset: 0 },
): Promise<InventoryRow[]> {
  return db
    .select()
    .from(urlInventory)
    .where(eq(urlInventory.projectId, projectId))
    .orderBy(asc(urlInventory.url))
    .limit(options.limit)
    .offset(options.offset);
}

async function countForProject(projectId: string): Promise<number> {
  const rows = await db
    .select({ count: sql<number>`count(*)` })
    .from(urlInventory)
    .where(eq(urlInventory.projectId, projectId));
  return rows[0]?.count ?? 0;
}

/** Manual editorial metadata (topic/intent/dates). Sets the publish-date
 *  source to "manual" when a date is supplied, so syncs never overwrite it. */
async function setManualMeta(input: {
  projectId: string;
  url: string;
  topic: string | null;
  intent: string | null;
  publishedAt: string | null;
  lastModifiedAt: string | null;
}): Promise<InventoryRow | null> {
  const [row] = await db
    .update(urlInventory)
    .set({
      topic: input.topic,
      intent: input.intent,
      ...(input.publishedAt !== null
        ? {
            publishedAt: input.publishedAt,
            publishDateSource: "manual" as const,
          }
        : {}),
      ...(input.lastModifiedAt !== null
        ? {
            lastModifiedAt: input.lastModifiedAt,
          }
        : {}),
      updatedAt: new Date().toISOString(),
    })
    .where(
      and(
        eq(urlInventory.projectId, input.projectId),
        eq(urlInventory.url, input.url),
      ),
    )
    .returning();
  return row ?? null;
}

export const InventoryRepository = {
  upsertFromAudit,
  listForProject,
  countForProject,
  setManualMeta,
};
