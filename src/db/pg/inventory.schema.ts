import { sql } from "drizzle-orm";
import {
  boolean,
  index,
  integer,
  pgTable,
  text,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { organization } from "./better-auth-schema";
import { projects } from "./app.schema";

// Timestamps are stored as *text* (same column shape as the SQLite schema); see
// the note in pg/app.schema.ts.
const isoNow = sql`to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

// Persistent per-project URL inventory. Mirrors inventory.schema.ts.
export const urlInventory = pgTable(
  "url_inventory",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    url: text("url").notNull(),
    title: text("title"),
    firstSeenAt: text("first_seen_at").notNull().default(isoNow),
    lastSeenAt: text("last_seen_at").notNull().default(isoNow),
    lastAuditId: text("last_audit_id"),
    statusCode: integer("status_code"),
    fetchClass: text("fetch_class", { enum: ["ok", "blocked", "error"] }),
    isIndexable: boolean("is_indexable"),
    canonicalUrl: text("canonical_url"),
    wordCount: integer("word_count"),
    internalLinkCount: integer("internal_link_count"),
    crawlDepth: integer("crawl_depth"),
    inSitemap: boolean("in_sitemap"),
    contentHash: text("content_hash"),
    publishedAt: text("published_at"),
    lastModifiedAt: text("last_modified_at"),
    sitemapLastmod: text("sitemap_lastmod"),
    publishDateSource: text("publish_date_source", {
      enum: ["jsonld", "sitemap", "manual", "unverified"],
    })
      .notNull()
      .default("unverified"),
    topic: text("topic"),
    intent: text("intent"),
    createdAt: text("created_at").notNull().default(isoNow),
    updatedAt: text("updated_at").notNull().default(isoNow),
  },
  (table) => [
    uniqueIndex("url_inventory_project_url_idx").on(table.projectId, table.url),
    index("url_inventory_organization_idx").on(table.organizationId),
  ],
);
