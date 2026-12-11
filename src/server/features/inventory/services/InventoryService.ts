import { AuditRepository } from "@/server/features/audit/repositories/AuditRepository";
import {
  getPagesForAudit,
} from "@/server/features/audit/repositories/auditPageQueries";
import {
  InventoryRepository,
  type InventoryRow,
  type InventoryUpsertPage,
} from "@/server/features/inventory/repositories/InventoryRepository";

type InventorySyncResult = {
  auditId: string | null;
  auditCompletedAt: string | null;
  upserted: number;
  /** URL inventory row count for the project after the sync. */
  total: number;
};

/** Group crawled pages by their visible-body hash so duplicate-content URLs
 *  carry each other's addresses into the verdict engine. */
function groupDuplicates(
  pages: Array<{ url: string; contentHash: string | null }>,
): Map<string, string[]> {
  const byHash = new Map<string, string[]>();
  for (const page of pages) {
    if (!page.contentHash) continue;
    const list = byHash.get(page.contentHash) ?? [];
    list.push(page.url);
    byHash.set(page.contentHash, list);
  }
  return byHash;
}

export const InventoryService = {
  /** Sync the URL inventory from the latest COMPLETED audit. Returns the
   *  audit used (null when the project has no completed audit yet). Manual
   *  editorial fields survive every sync. */
  async syncFromLatestAudit(input: {
    projectId: string;
    organizationId: string;
  }): Promise<InventorySyncResult> {
    const audit = await AuditRepository.getLatestAuditForProject(
      input.projectId,
    );
    if (!audit || audit.status !== "completed") {
      const total = await InventoryRepository.countForProject(input.projectId);
      return {
        auditId: null,
        auditCompletedAt: null,
        upserted: 0,
        total,
      };
    }

    const pages = await getPagesForAudit(audit.id);
    const upserts: InventoryUpsertPage[] = pages.map((page) => ({
      url: page.url,
      title: page.title,
      statusCode: page.statusCode,
      fetchClass: page.fetchClass,
      isIndexable: page.isIndexable,
      canonicalUrl: page.canonicalUrl,
      wordCount: page.wordCount,
      internalLinkCount: page.internalLinkCount,
      crawlDepth: page.crawlDepth,
      inSitemap: page.inSitemap,
      contentHash: page.contentHash,
      publishedAt: page.publishedAt,
      lastModifiedAt: page.lastModifiedAt,
      sitemapLastmod: page.sitemapLastmod,
    }));

    await InventoryRepository.upsertFromAudit({
      projectId: input.projectId,
      organizationId: input.organizationId,
      auditId: audit.id,
      pages: upserts,
    });

    const total = await InventoryRepository.countForProject(input.projectId);
    return {
      auditId: audit.id,
      auditCompletedAt: audit.completedAt,
      upserted: upserts.length,
      total,
    };
  },

  /** Inventory rows plus the duplicate-URL companions per row (from the same
   *  audit crawl), ready for verdict generation. */
  async listWithDuplicates(projectId: string): Promise<
    Array<InventoryRow & { duplicateUrls: string[] }>
  > {
    const rows = await InventoryRepository.listForProject(projectId);
    if (rows.length === 0) return [];

    const auditId = rows[0]?.lastAuditId;
    if (!auditId) return rows.map((row) => ({ ...row, duplicateUrls: [] }));

    const pages = await getPagesForAudit(auditId);
    const duplicates = groupDuplicates(pages);
    return rows.map((row) => ({
      ...row,
      duplicateUrls:
        (row.contentHash ? duplicates.get(row.contentHash) : undefined)?.filter(
          (url) => url !== row.url,
        ) ?? [],
    }));
  },
};
