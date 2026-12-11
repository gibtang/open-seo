import type {
  Ga4RunReportRequest,
  Ga4RunReportResponse,
} from "@/server/lib/ga4Client";

// Whitelisted Data API names (see the official schema:
// https://developers.google.com/analytics/devguides/reporting/data/v1/api-schema).
// `keyEvents` is the current name of the conversions metric (GA4 renamed
// "conversions" to "key events"); it is what per-URL conversion reporting uses.
export const GA4_DIMENSIONS = [
  "pagePath",
  "fullPageUrl",
  "hostName",
  "landingPage",
  "pageTitle",
  "date",
  "deviceCategory",
  "country",
  "sessionDefaultChannelGroup",
  "eventName",
] as const;

export const GA4_METRICS = [
  "sessions",
  "screenPageViews",
  "engagedSessions",
  "engagementRate",
  "keyEvents",
  "totalUsers",
  "newUsers",
  "activeUsers",
  "averageSessionDuration",
  "bounceRate",
  "eventCount",
] as const;

// Default per-URL metric set for lifecycle/reporting: reach + engagement +
// conversions, the portfolio needs from issue #1.
export const GA4_URL_METRIC_SET = [
  "sessions",
  "screenPageViews",
  "engagedSessions",
  "engagementRate",
  "keyEvents",
] as const;

export const GA4_DATE_RANGES = [
  "last_7_days",
  "last_28_days",
  "last_90_days",
  "last_6_months",
  "last_12_months",
] as const;

export type Ga4Dimension = (typeof GA4_DIMENSIONS)[number];
export type Ga4Metric = (typeof GA4_METRICS)[number];
export type Ga4DateRange = (typeof GA4_DATE_RANGES)[number];

// GA4 reporting data trails by roughly a day; default convenience windows end
// yesterday to keep totals stable.
const GA4_DATA_LAG_DAYS = 1;
// Data API hard cap per request.
const GA4_MAX_ROW_LIMIT = 250_000;
export const GA4_DEFAULT_ROW_LIMIT = 1_000;

export type Ga4ReportInput = {
  projectId: string;
  dimensions?: Ga4Dimension[];
  metrics?: Ga4Metric[];
  dateRange?: Ga4DateRange;
  startDate?: string;
  endDate?: string;
  /** Restrict the report to specific values of the first dimension. */
  dimensionValues?: string[];
  rowLimit?: number;
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function formatDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function subtractUtcMonths(date: Date, months: number): Date {
  const day = date.getUTCDate();
  const d = new Date(date);
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - months);
  const daysInTargetMonth = new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0),
  ).getUTCDate();
  d.setUTCDate(Math.min(day, daysInTargetMonth));
  return d;
}

function subtractRange(end: Date, range: Ga4DateRange): Date {
  const d = new Date(end);
  switch (range) {
    case "last_7_days":
      d.setUTCDate(d.getUTCDate() - 7);
      break;
    case "last_28_days":
      d.setUTCDate(d.getUTCDate() - 28);
      break;
    case "last_90_days":
      d.setUTCDate(d.getUTCDate() - 90);
      break;
    case "last_6_months":
      return subtractUtcMonths(d, 6);
    case "last_12_months":
      return subtractUtcMonths(d, 12);
  }
  return d;
}

/** Resolve a convenience `dateRange` or explicit start/end into GA4 dates.
 *  Mirrors the GSC helper's contract (UTC YYYY-MM-DD, lag-adjusted end);
 *  `today` is injectable for deterministic tests. GA4 properties commonly
 *  retain 2-14 months of event data, so the window is the caller's choice —
 *  the API serves what it has. */
export function resolveGa4DateRange(
  input: Pick<Ga4ReportInput, "dateRange" | "startDate" | "endDate">,
  today: Date = new Date(),
): { startDate: string; endDate: string } {
  if (input.startDate && input.endDate) {
    return { startDate: input.startDate, endDate: input.endDate };
  }

  const end = new Date(today);
  end.setUTCDate(end.getUTCDate() - GA4_DATA_LAG_DAYS);
  const start = subtractRange(end, input.dateRange ?? "last_28_days");
  return { startDate: formatDate(start), endDate: formatDate(end) };
}

/** Build the Data API request for a project-scoped report. Exported for
 *  tests: dimension/metric whitelists and the filter shape are pinned here. */
export function buildGa4ReportRequest(
  input: Ga4ReportInput,
  today: Date = new Date(),
): Ga4RunReportRequest {
  const { startDate, endDate } = resolveGa4DateRange(input, today);
  const dimensions = input.dimensions?.length
    ? input.dimensions
    : (["pagePath"] as Ga4Dimension[]);
  const metrics = input.metrics?.length
    ? input.metrics
    : (GA4_URL_METRIC_SET as readonly Ga4Metric[]);

  const request: Ga4RunReportRequest = {
    startDate,
    endDate,
    dimensions: [...dimensions],
    metrics: [...metrics],
    limit: clamp(
      input.rowLimit ?? GA4_DEFAULT_ROW_LIMIT,
      1,
      GA4_MAX_ROW_LIMIT,
    ),
  };
  if (input.dimensionValues && input.dimensionValues.length > 0) {
    request.dimensionFilter = {
      operator: "in",
      dimension: dimensions[0],
      values: input.dimensionValues,
    };
  }
  return request;
}

/** Flatten a `runReport` response into objects keyed by dimension/metric name
 *  (e.g. `{ pagePath: "/guide", sessions: 12, keyEvents: 1 }`), so consumers
 *  never depend on column ordering. Rows shorter than the header list are
 *  skipped (the client already drops malformed rows defensively). */
export function toGa4NamedRows(
  request: Ga4RunReportRequest,
  response: Ga4RunReportResponse,
): Array<Record<string, string | number>> {
  const named: Array<Record<string, string | number>> = [];
  for (const row of response.rows) {
    if (row.dimensions.length < request.dimensions.length) continue;
    if (row.metrics.length < request.metrics.length) continue;
    const out: Record<string, string | number> = {};
    request.dimensions.forEach((name, index) => {
      out[name] = row.dimensions[index];
    });
    request.metrics.forEach((name, index) => {
      out[name] = row.metrics[index];
    });
    named.push(out);
  }
  return named;
}

/** Build the Data API `runReport` request body from the whitelisted request.
 *  Exported for the client and tests: the dimension/metric name mapping and
 *  the date-window math live here. */
export function buildRunReportBody(
  request: Ga4RunReportRequest,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    dateRanges: [{ startDate: request.startDate, endDate: request.endDate }],
    dimensions: request.dimensions.map((name) => ({ name })),
    metrics: request.metrics.map((name) => ({ name })),
    // GA4 omits all-zero rows by default; keepEmptyRows stays false so
    // per-URL reports don't drown in dead paths.
    keepEmptyRows: false,
  };
  if (request.dimensionFilter) {
    body.dimensionFilter = {
      filter: {
        fieldName: request.dimensionFilter.dimension,
        inList: { values: request.dimensionFilter.values },
      },
    };
  }
  if (request.limit !== undefined) body.limit = String(request.limit);
  if (request.offset !== undefined) body.offset = String(request.offset);
  return body;
}
