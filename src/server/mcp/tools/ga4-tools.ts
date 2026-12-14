import { z } from "zod";
import { buildProjectMeta } from "@/server/mcp/context";
import { mcpResponse } from "@/server/mcp/formatters";
import { optionalMetaOutputSchema } from "@/server/mcp/output-schemas";
import { withMcpProjectAuth } from "@/server/mcp/project-auth";
import { projectIdSchema } from "@/server/mcp/schemas";
import { formatMcpTable, type McpTableColumn } from "@/server/mcp/table";
import { hasSelfHostedGa4AuthorizationConfig } from "@/server/features/ga4/oauth-config";
import { isHostedServerAuthMode } from "@/server/lib/runtime-env";
import { Ga4Service } from "@/server/features/ga4/services/Ga4Service";
import {
  GA4_DATE_RANGES,
  GA4_DEFAULT_ROW_LIMIT,
  GA4_DIMENSIONS,
  GA4_METRICS,
  type Ga4ReportInput,
} from "@/server/features/ga4/ga4Report";
import { Ga4ApiError, Ga4TokenError } from "@/server/lib/ga4Client";
import { GA4_SELF_HOSTED_SETUP_DOCS_URL } from "@/shared/ga4";

type NamedRow = Record<string, string | number>;

const COLUMNS: McpTableColumn<NamedRow>[] = [
  {
    header: "path",
    value: (row) => String(row.pagePath ?? row.hostName ?? row.date ?? "—"),
  },
  { header: "views", value: (row) => row.screenPageViews },
  { header: "sessions", value: (row) => row.sessions },
  { header: "engaged", value: (row) => row.engagedSessions },
  {
    header: "engagementRate",
    value: (row) => row.engagementRate,
    format: (value) =>
      typeof value === "number" ? `${(value * 100).toFixed(1)}%` : "—",
  },
  { header: "keyEvents", value: (row) => row.keyEvents },
];

function describeGa4Error(error: unknown): string {
  if (error instanceof Ga4TokenError) {
    return "The Google Analytics connection has expired or was revoked. Reconnect it from the project settings.";
  }
  if (error instanceof Ga4ApiError) {
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

const reportInputSchema = {
  projectId: projectIdSchema,
  dimensions: z
    .array(z.enum(GA4_DIMENSIONS))
    .min(1)
    .max(4)
    .optional()
    .describe(
      "Group rows by these dimensions. Default ['pagePath'] for per-URL metrics. Add 'date' for a time series.",
    ),
  metrics: z
    .array(z.enum(GA4_METRICS))
    .min(1)
    .max(8)
    .optional()
    .describe(
      "Metrics to report. Default: sessions, screenPageViews, engagedSessions, engagementRate, keyEvents (conversions).",
    ),
  dateRange: z
    .enum(GA4_DATE_RANGES)
    .optional()
    .describe(
      "Convenience window (default last_28_days). Ignored if startDate+endDate are given.",
    ),
  startDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional()
    .describe("Start date (YYYY-MM-DD, UTC)."),
  endDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional()
    .describe("End date (YYYY-MM-DD, UTC)."),
  dimensionValues: z
    .array(z.string().min(1))
    .max(50)
    .optional()
    .describe(
      "Restrict the report to these values of the FIRST dimension (e.g. specific pagePaths).",
    ),
  rowLimit: z
    .number()
    .int()
    .min(1)
    .max(25_000)
    .optional()
    .describe(`Rows to return (default ${GA4_DEFAULT_ROW_LIMIT}).`),
} as const;

type ReportArgs = z.infer<z.ZodObject<typeof reportInputSchema>>;

/** Free first-party GA4 reporting, mirroring get_search_console_performance:
 *  per-URL sessions, engagement, and conversions alongside Search Console. */
export const getGa4ReportTool = {
  name: "get_ga4_report",
  config: {
    title: "Get GA4 report",
    description:
      "Google Analytics 4 Data API report for the project's connected property: per-URL sessions, views, engaged sessions, engagement rate, and key events (conversions), or any supported GA4 dimension/metric combination. Free — first-party GA4 data, no credits. Requires the GA4 connection (project settings).",
    inputSchema: reportInputSchema,
    outputSchema: z
      .object({
        propertyId: z.string(),
        propertyName: z.string().nullable(),
        startDate: z.string(),
        endDate: z.string(),
        rows: z.array(z.record(z.string(), z.union([z.string(), z.number()]))),
        rowCount: z.number(),
        ...optionalMetaOutputSchema,
      })
      .passthrough(),
    annotations: {
      readOnlyHint: true,
      openWorldHint: true,
      destructiveHint: false,
    },
  },
  handler: withMcpProjectAuth(async (args: ReportArgs, context) => {
    const hosted = await isHostedServerAuthMode();
    const configured = hosted || (await hasSelfHostedGa4AuthorizationConfig());
    if (!configured) {
      return mcpResponse({
        text: `This self-hosted OpenSEO deployment is not configured for Google Analytics yet. Set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, and BETTER_AUTH_SECRET, then connect GA4 from the project's settings page. Setup docs: ${GA4_SELF_HOSTED_SETUP_DOCS_URL}`,
        meta: buildProjectMeta(context, args.projectId),
        structuredContent: {
          ok: false,
          connected: false,
          reason: "ga4_oauth_not_configured",
          setupDocsUrl: GA4_SELF_HOSTED_SETUP_DOCS_URL,
        },
      });
    }

    const input: Ga4ReportInput = {
      projectId: args.projectId,
      dimensions: args.dimensions,
      metrics: args.metrics,
      dateRange: args.dateRange,
      startDate: args.startDate,
      endDate: args.endDate,
      dimensionValues: args.dimensionValues,
      rowLimit: args.rowLimit,
    };

    try {
      const result = await Ga4Service.getReport(input);
      const { startDate, endDate } = {
        startDate: result.request.startDate,
        endDate: result.request.endDate,
      };
      const summary = `GA4 ${result.propertyId}${result.propertyName ? ` (${result.propertyName})` : ""}, ${startDate}..${endDate}: ${result.rows.length} row(s).`;
      const table =
        result.rows.length > 0
          ? formatMcpTable(result.rows.slice(0, 100), COLUMNS)
          : "No rows for this window.";

      return mcpResponse({
        text: `${summary}\n\n${table}`,
        meta: buildProjectMeta(context, args.projectId),
        structuredContent: {
          ok: true,
          propertyId: result.propertyId,
          propertyName: result.propertyName,
          startDate,
          endDate,
          rows: result.rows,
          rowCount: result.rows.length,
        },
      });
    } catch (error) {
      return mcpResponse({
        text: describeGa4Error(error),
        meta: buildProjectMeta(context, args.projectId),
        structuredContent: {
          ok: false,
          connected: false,
          reason: "ga4_api_error",
          error: describeGa4Error(error),
        },
      });
    }
  }),
};
