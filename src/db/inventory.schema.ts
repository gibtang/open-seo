import {
  integer,
  sqliteTable,
  text,
  uniqueIndex,
  index,
} from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";
import { organization } from "./better-auth-schema";
import { projects } from "./app.schema";

// Persistent per-project URL inventory — the stable "every URL we know about"
// table that audits, Search Console, GA4, and lifecycle verdicts all join
// against. Crawl-sourced columns refresh on every audit sync; manual columns
// (topic, intent, dates) survive syncs untouched.
export const urlInventory = sqliteTable(
  "url_inventory",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    // Absolute URL, normalized the same way as audit page URLs.
    url: text("url").notNull(),
    title: text("title"),
    // First/last time this URL appeared in a synced audit crawl.
    firstSeenAt: text("first_seen_at")
      .notNull()
      .default(sql`(current_timestamp)`),
    lastSeenAt: text("last_seen_at")
      .notNull()
      .default(sql`(current_timestamp)`),
    lastAuditId: text("last_audit_id"),
    // Latest crawl facts (denormalized from audit_pages of the last audit).
    statusCode: integer("status_code"),
    fetchClass: text("fetch_class", { enum: ["ok", "blocked", "error"] }),
    isIndexable: integer("is_indexable", { mode: "boolean" }),
    canonicalUrl: text("canonical_url"),
    wordCount: integer("word_count"),
    internalLinkCount: integer("internal_link_count"),
    crawlDepth: integer("crawl_depth"),
    inSitemap: integer("in_sitemap", { mode: "boolean" }),
    // Visible-body hash from the last audit crawl, for duplicate-content
    // grouping without re-joining audit_pages.
    contentHash: text("content_hash"),
    // Publish/lastmod enrichment. publishedAt/lastModifiedAt come from the
    // page's JSON-LD or article meta; sitemapLastmod from the sitemap entry.
    publishedAt: text("published_at"),
    lastModifiedAt: text("last_modified_at"),
    sitemapLastmod: text("sitemap_lastmod"),
    // Where the best publish date came from: structured data on the page,
    // the sitemap, a manual override, or nothing verified yet.
    publishDateSource: text("publish_date_source", {
      enum: ["jsonld", "sitemap", "manual", "unverified"],
    })
      .notNull()
      .default("unverified"),
    // Manual editorial fields (set via server functions; never touched by sync).
    topic: text("topic"),
    intent: text("intent"),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(current_timestamp)`),
    updatedAt: text("updated_at")
      .notNull()
      .default(sql`(current_timestamp)`),
  },
  (table) => [
    uniqueIndex("url_inventory_project_url_idx").on(table.projectId, table.url),
    index("url_inventory_organization_idx").on(table.organizationId),
  ],
);
