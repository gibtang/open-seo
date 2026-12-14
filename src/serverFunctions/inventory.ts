import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { InventoryRepository } from "@/server/features/inventory/repositories/InventoryRepository";
import { InventoryService } from "@/server/features/inventory/services/InventoryService";
import { requireProjectContext } from "@/serverFunctions/middleware";

const projectScopedSchema = z.object({ projectId: z.string().min(1) });

const listSchema = projectScopedSchema.extend({
  page: z.number().int().min(1).default(1),
  pageSize: z.number().int().min(1).max(500).default(100),
});

const metaSchema = projectScopedSchema.extend({
  url: z.string().url(),
  topic: z.string().max(200).nullish(),
  intent: z.string().max(200).nullish(),
  publishedAt: z.string().nullish(),
  lastModifiedAt: z.string().nullish(),
});

/** The persistent URL inventory (crawl + publish/lastmod + manual topic and
 *  intent), synced from the latest completed audit on read. */
export const getInventory = createServerFn({ method: "POST" })
  .middleware(requireProjectContext)
  .validator(listSchema)
  .handler(async ({ data, context }) => {
    await InventoryService.syncFromLatestAudit({
      projectId: context.projectId,
      organizationId: context.organizationId,
    });
    const rows = await InventoryRepository.listForProject(context.projectId, {
      limit: data.pageSize,
      offset: (data.page - 1) * data.pageSize,
    });
    const total = await InventoryRepository.countForProject(context.projectId);
    return {
      page: data.page,
      pageSize: data.pageSize,
      total,
      rows: rows.map((row) => ({
        url: row.url,
        title: row.title,
        statusCode: row.statusCode,
        isIndexable: row.isIndexable,
        canonicalUrl: row.canonicalUrl,
        wordCount: row.wordCount,
        inSitemap: row.inSitemap,
        firstSeenAt: row.firstSeenAt,
        lastSeenAt: row.lastSeenAt,
        publishedAt: row.publishedAt,
        lastModifiedAt: row.lastModifiedAt,
        sitemapLastmod: row.sitemapLastmod,
        publishDateSource: row.publishDateSource,
        topic: row.topic,
        intent: row.intent,
      })),
    };
  });

/** Manual editorial enrichment: topic, intent, and date overrides. These
 *  fields survive every audit sync. */
export const setInventoryMeta = createServerFn({ method: "POST" })
  .middleware(requireProjectContext)
  .validator(metaSchema)
  .handler(async ({ data, context }) => {
    for (const date of [data.publishedAt, data.lastModifiedAt]) {
      if (date && Number.isNaN(Date.parse(date))) {
        throw new Error(`Invalid date: ${date}`);
      }
    }
    const row = await InventoryRepository.setManualMeta({
      projectId: context.projectId,
      url: data.url,
      topic: data.topic ?? null,
      intent: data.intent ?? null,
      publishedAt: data.publishedAt ?? null,
      lastModifiedAt: data.lastModifiedAt ?? null,
    });
    return { updated: Boolean(row) };
  });
