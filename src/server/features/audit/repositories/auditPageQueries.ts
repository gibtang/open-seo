import { eq } from "drizzle-orm";
import { db } from "@/db";
import { auditPages } from "@/db/schema";

/**
 * Read-side page/issue queries for one audit. Lives beside AuditRepository
 * (same pattern as auditSummaryQueries) to keep the main repository under the
 * file-size limit.
 */

/** One crawled page as surfaced to inventory/lifecycle consumers. */
type AuditPageRow = {
  id: string;
  url: string;
  statusCode: number | null;
  fetchClass: "ok" | "blocked" | "error";
  redirectUrl: string | null;
  title: string | null;
  metaDescription: string | null;
  wordCount: number;
  isIndexable: boolean;
  canonicalUrl: string | null;
  crawlDepth: number | null;
  inSitemap: boolean;
  internalLinkCount: number;
  responseTimeMs: number | null;
  publishedAt: string | null;
  lastModifiedAt: string | null;
  sitemapLastmod: string | null;
  contentHash: string | null;
};

export async function getPagesForAudit(
  auditId: string,
): Promise<AuditPageRow[]> {
  return db
    .select({
      id: auditPages.id,
      url: auditPages.url,
      statusCode: auditPages.statusCode,
      fetchClass: auditPages.fetchClass,
      redirectUrl: auditPages.redirectUrl,
      title: auditPages.title,
      metaDescription: auditPages.metaDescription,
      wordCount: auditPages.wordCount,
      isIndexable: auditPages.isIndexable,
      canonicalUrl: auditPages.canonicalUrl,
      crawlDepth: auditPages.crawlDepth,
      inSitemap: auditPages.inSitemap,
      internalLinkCount: auditPages.internalLinkCount,
      responseTimeMs: auditPages.responseTimeMs,
      publishedAt: auditPages.publishedAt,
      lastModifiedAt: auditPages.lastModifiedAt,
      sitemapLastmod: auditPages.sitemapLastmod,
      contentHash: auditPages.contentHash,
    })
    .from(auditPages)
    .where(eq(auditPages.auditId, auditId));
}

export async function hasPagesForAudit(auditId: string): Promise<boolean> {
  const rows = await db
    .select({ id: auditPages.id })
    .from(auditPages)
    .where(eq(auditPages.auditId, auditId))
    .limit(1);
  return rows.length > 0;
}
