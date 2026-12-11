import { z } from "zod";
import { buildProjectMeta } from "@/server/mcp/context";
import { mcpResponse } from "@/server/mcp/formatters";
import {
  looseObjectOutputSchema,
  optionalMetaOutputSchema,
} from "@/server/mcp/output-schemas";
import { withMcpProjectAuth } from "@/server/mcp/project-auth";
import { projectIdSchema } from "@/server/mcp/schemas";
import { formatMcpTable, type McpTableColumn } from "@/server/mcp/table";
import { captureServerEvent } from "@/server/lib/posthog";
import { LifecycleService } from "@/server/features/lifecycle/services/LifecycleService";
import { PortfolioReviewService } from "@/server/features/portfolio-review/services/PortfolioReviewService";
import {
  PORTFOLIO_CADENCES,
  type PortfolioCadence,
} from "@/shared/portfolio-review";
import { InventoryService } from "@/server/features/inventory/services/InventoryService";
import { LIFECYCLE_VERDICTS } from "@/shared/lifecycle";

// Shape of the payload PortfolioReviewService writes into portfolio_review_runs.
// Validated on read — never cast.
const runPayloadSchema = z.object({
  evaluatedUrls: z.number().default(0),
  insertedRecommendations: z.number().default(0),
  verdictCounts: z.record(z.string(), z.number()).default({}),
});

// ─── get_url_inventory ───────────────────────────────────────────────────────

const inventoryRowColumns: McpTableColumn<{
  url: string;
  statusCode: number | null;
  isIndexable: boolean | null;
  publishedAt: string | null;
  lastModifiedAt: string | null;
  sitemapLastmod: string | null;
  publishDateSource: string;
  topic: string | null;
  intent: string | null;
}>[] = [
  { header: "url", value: (row) => row.url },
  { header: "status", value: (row) => row.statusCode },
  { header: "indexable", value: (row) => row.isIndexable },
  { header: "published", value: (row) => row.publishedAt ?? "unverified" },
  {
    header: "lastModified",
    value: (row) => row.lastModifiedAt ?? row.sitemapLastmod ?? "unverified",
  },
  { header: "dateSource", value: (row) => row.publishDateSource },
  { header: "topic", value: (row) => row.topic },
  { header: "intent", value: (row) => row.intent },
];

const inventoryInputSchema = {
  projectId: projectIdSchema,
  limit: z
    .number()
    .int()
    .min(1)
    .max(1000)
    .optional()
    .describe("Rows to return (default 200)."),
  verdict: z
    .enum(LIFECYCLE_VERDICTS)
    .optional()
    .describe(
      "Filter to URLs whose latest lifecycle verdict matches (from open recommendations).",
    ),
} as const;

type InventoryArgs = z.infer<z.ZodObject<typeof inventoryInputSchema>>;

export const getUrlInventoryTool = {
  name: "get_url_inventory",
  config: {
    title: "Get URL inventory",
    description:
      "The project's persistent URL inventory: every known URL with latest crawl status, publish/lastmod dates (from JSON-LD, sitemap lastmod, or manual entry), and manual topic/intent fields. Syncs from the latest completed audit on call. Free — reads OpenSEO state.",
    inputSchema: inventoryInputSchema,
    outputSchema: z
      .object({
        total: z.number(),
        auditId: z.string().nullable(),
        rows: z.array(looseObjectOutputSchema),
        ...optionalMetaOutputSchema,
      })
      .passthrough(),
    annotations: {
      readOnlyHint: true,
      openWorldHint: false,
      destructiveHint: false,
    },
  },
  handler: withMcpProjectAuth(async (args: InventoryArgs, context) => {
    const sync = await InventoryService.syncFromLatestAudit({
      projectId: args.projectId,
      organizationId: context.auth.organizationId,
    });
    let rows = await InventoryService.listWithDuplicates(args.projectId);
    if (args.verdict) {
      const recommendations = await LifecycleService.listRecommendations({
        projectId: args.projectId,
        status: "pending_approval",
        limit: 1000,
      });
      const matching = new Set(
        recommendations
          .filter((row) => row.verdict === args.verdict)
          .map((row) => row.url),
      );
      rows = rows.filter((row) => matching.has(row.url));
    }
    const limit = args.limit ?? 200;
    const capped = rows.slice(0, limit);

    const tableRows = capped.map((row) => ({
      url: row.url,
      statusCode: row.statusCode,
      isIndexable: row.isIndexable,
      publishedAt: row.publishedAt,
      lastModifiedAt: row.lastModifiedAt,
      sitemapLastmod: row.sitemapLastmod,
      publishDateSource: row.publishDateSource,
      topic: row.topic,
      intent: row.intent,
      duplicateUrls: row.duplicateUrls,
    }));

    const text =
      capped.length === 0
        ? `URL inventory is empty${sync.auditId ? "" : " — no completed site audit yet. Run run_site_audit first."}`
        : formatMcpTable(tableRows, inventoryRowColumns) +
          (rows.length > capped.length
            ? `\n(+${rows.length - capped.length} more — raise the limit or filter by verdict.)`
            : "");

    return mcpResponse({
      text: text,
      meta: buildProjectMeta(context, args.projectId),
      structuredContent: {
        ok: true,
        total: rows.length,
        auditId: sync.auditId,
        rows: tableRows,
      },
    });
  }),
};

// ─── get_lifecycle_recommendations ───────────────────────────────────────────

const recommendationsInputSchema = {
  projectId: projectIdSchema,
  status: z
    .enum(["pending_approval", "approved", "rejected", "dismissed"])
    .optional()
    .describe("Filter by approval status (default: all)."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(500)
    .optional()
    .describe("Rows to return (default 100)."),
} as const;

type RecommendationsArgs = z.infer<
  z.ZodObject<typeof recommendationsInputSchema>
>;

const recommendationColumns: McpTableColumn<{
  verdict: string;
  url: string;
  status: string;
  requiresApproval: boolean;
  proposedAction: string | null;
}>[] = [
  { header: "verdict", value: (row) => row.verdict },
  { header: "url", value: (row) => row.url },
  { header: "status", value: (row) => row.status },
  {
    header: "approval",
    value: (row) =>
      row.requiresApproval ? "HUMAN APPROVAL REQUIRED" : "advisory",
  },
  { header: "proposed", value: (row) => row.proposedAction },
];

export const getLifecycleRecommendationsTool = {
  name: "get_lifecycle_recommendations",
  config: {
    title: "Get lifecycle recommendations",
    description:
      "Per-URL KEEP/UPDATE/MERGE/PRUNE/INVESTIGATE lifecycle recommendations with decay and cannibalisation signals. Read-only BY DESIGN: approving destructive recommendations (PRUNE/MERGE) happens in the dashboard by a human — this tool can never approve, delete, noindex, merge, or redirect anything.",
    inputSchema: recommendationsInputSchema,
    outputSchema: z
      .object({
        counts: looseObjectOutputSchema,
        recommendations: z.array(looseObjectOutputSchema),
        ...optionalMetaOutputSchema,
      })
      .passthrough(),
    annotations: {
      readOnlyHint: true,
      openWorldHint: false,
      destructiveHint: false,
    },
  },
  handler: withMcpProjectAuth(async (args: RecommendationsArgs, context) => {
    const [recommendations, counts] = await Promise.all([
      LifecycleService.listRecommendations({
        projectId: args.projectId,
        status: args.status,
        limit: args.limit ?? 100,
      }),
      LifecycleService.countsByStatus(args.projectId),
    ]);

    const rows = recommendations.map((row) => ({
      id: row.id,
      url: row.url,
      verdict: row.verdict,
      status: row.status,
      requiresApproval: row.requiresApproval,
      destructiveAction: row.destructiveAction,
      proposedAction: row.proposedAction,
      signals: JSON.parse(row.signalsJson) as unknown,
      runId: row.runId,
    }));

    const summary = Object.entries(counts)
      .map(([status, count]) => `${status}: ${count}`)
      .join(", ");

    return mcpResponse({
      text:
        rows.length === 0
          ? `No lifecycle recommendations${args.status ? ` with status ${args.status}` : ""}. Counts — ${summary}. Run a portfolio review to generate verdicts.`
          : formatMcpTable(rows, recommendationColumns) +
            `\n\nCounts — ${summary}. Approvals happen in the dashboard; this tool is read-only.`,
      meta: buildProjectMeta(context, args.projectId),
      structuredContent: {
        ok: true,
        counts,
        recommendations: rows,
      },
    });
  }),
};

// ─── run_portfolio_review ────────────────────────────────────────────────────

const runReviewInputSchema = {
  projectId: projectIdSchema,
  cadence: z
    .enum(PORTFOLIO_CADENCES)
    .optional()
    .describe(
      "Review depth (default manual full review: inventory sync + GSC/GA4 windows + verdicts).",
    ),
} as const;

type RunReviewArgs = z.infer<z.ZodObject<typeof runReviewInputSchema>>;

export const runPortfolioReviewTool = {
  name: "run_portfolio_review",
  config: {
    title: "Run portfolio review",
    description:
      "Run the recurring portfolio SEO review for one project now: syncs the URL inventory, collects GSC/GA4 windows, and (for quarterly+ cadences) generates lifecycle verdicts. Logs the full payload (and any error) into portfolio_review_runs. Never deletes, noindexes, merges, redirects, or auto-approves anything.",
    inputSchema: runReviewInputSchema,
    outputSchema: z
      .object({
        runId: z.string(),
        status: z.string(),
        payload: looseObjectOutputSchema,
        ...optionalMetaOutputSchema,
      })
      .passthrough(),
    annotations: {
      readOnlyHint: false,
      openWorldHint: false,
      destructiveHint: false,
    },
  },
  handler: withMcpProjectAuth(async (args: RunReviewArgs, context) => {
    const cadence: PortfolioCadence = args.cadence ?? "manual";
    // A manual run arms the project's recurring schedules (monthly +
    // quarterly + half-yearly + annually) so the portfolio program is active.
    await PortfolioReviewService.ensureDefaultSchedules({
      projectId: args.projectId,
      organizationId: context.auth.organizationId,
      nowIso: new Date().toISOString(),
    });
    const run = await PortfolioReviewService.runForProject({
      projectId: args.projectId,
      organizationId: context.auth.organizationId,
      cadence,
      trigger: "mcp",
      triggeredBy: context.auth.userId,
    });

    void captureServerEvent({
      distinctId: context.auth.userId,
      event: "portfolio_review:run",
      organizationId: context.auth.organizationId,
      properties: { project_id: args.projectId, cadence, trigger: "mcp" },
    });

    const payload = runPayloadSchema.parse(run.payload);
    const verdictSummary = Object.entries(payload.verdictCounts)
      .map(([verdict, count]) => `${verdict}: ${count}`)
      .join(", ");

    return mcpResponse({
      text: run.errorMessage
        ? `Review ${run.id} FAILED: ${run.errorMessage}`
        : `Review ${run.id} completed (${cadence}). ${payload.evaluatedUrls} URLs evaluated${verdictSummary ? ` — ${verdictSummary}` : ""}. ${payload.insertedRecommendations} new recommendation(s). Full payload stored in portfolio_review_runs; destructive actions remain human-only.`,
      meta: buildProjectMeta(context, args.projectId),
      structuredContent: {
        ok: !run.errorMessage,
        runId: run.id,
        status: run.status,
        payload: run.payload,
      },
    });
  }),
};

// ─── get_portfolio_review_runs ───────────────────────────────────────────────

const runsInputSchema = {
  projectId: projectIdSchema,
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .describe("Runs to return (default 10, newest first)."),
  includePayload: z
    .boolean()
    .optional()
    .describe(
      "Include the full stored payload JSON of the latest run (default false).",
    ),
} as const;

type RunsArgs = z.infer<z.ZodObject<typeof runsInputSchema>>;

const runColumns: McpTableColumn<{
  id: string;
  cadence: string;
  trigger: string;
  status: string;
  startedAt: string;
  errorMessage: string | null;
}>[] = [
  { header: "run", value: (row) => row.id },
  { header: "cadence", value: (row) => row.cadence },
  { header: "trigger", value: (row) => row.trigger },
  { header: "status", value: (row) => row.status },
  { header: "started", value: (row) => row.startedAt },
  { header: "error", value: (row) => row.errorMessage },
];

export const getPortfolioReviewRunsTool = {
  name: "get_portfolio_review_runs",
  config: {
    title: "Get portfolio review runs",
    description:
      "Recent portfolio review runs with status, cadence, trigger, and error payloads. Every run stores its full payload (and full error) in the database — this reads them back. Read-only.",
    inputSchema: runsInputSchema,
    outputSchema: z
      .object({
        runs: z.array(looseObjectOutputSchema),
        latestPayload: looseObjectOutputSchema.nullable(),
        ...optionalMetaOutputSchema,
      })
      .passthrough(),
    annotations: {
      readOnlyHint: true,
      openWorldHint: false,
      destructiveHint: false,
    },
  },
  handler: withMcpProjectAuth(async (args: RunsArgs, context) => {
    const runs = await PortfolioReviewService.listRuns({
      projectId: args.projectId,
      limit: args.limit ?? 10,
    });
    const rows = runs.map((run) => ({
      id: run.id,
      cadence: run.cadence,
      trigger: run.trigger,
      status: run.status,
      startedAt: run.startedAt,
      completedAt: run.completedAt,
      errorMessage: run.errorMessage,
    }));

    let latestPayload: Record<string, unknown> | null = null;
    const latestJson = args.includePayload ? runs[0]?.payloadJson : undefined;
    if (latestJson) {
      const parsed = looseObjectOutputSchema.safeParse(JSON.parse(latestJson));
      if (parsed.success) {
        latestPayload = parsed.data;
      }
    }

    return mcpResponse({
      text:
        rows.length === 0
          ? "No portfolio review runs yet. Use run_portfolio_review or wait for the cron schedule."
          : formatMcpTable(rows, runColumns),
      meta: buildProjectMeta(context, args.projectId),
      structuredContent: {
        ok: true,
        runs: rows,
        latestPayload,
      },
    });
  }),
};
