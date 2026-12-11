import { z } from "zod";
import { getAuth } from "@/lib/auth";
import { GA4_OAUTH_PROVIDER_ID } from "@/shared/ga4";
import { buildRunReportBody } from "@/server/features/ga4/ga4Report";

const GA4_DATA_API_BASE = "https://analyticsdata.googleapis.com/v1beta";
const GA4_ADMIN_API_BASE = "https://analyticsadmin.googleapis.com/v1beta";
const GOOGLE_USERINFO_URL = "https://openidconnect.googleapis.com/v1/userinfo";
// accountSummaries pages; the Admin API caps pageSize at 200.
const ACCOUNT_SUMMARIES_PAGE_SIZE = 200;
const MAX_ACCOUNT_SUMMARY_PAGES = 10;

/** A Google Analytics API call returned a non-2xx status. */
export class Ga4ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly body?: string,
  ) {
    super(message);
    this.name = "Ga4ApiError";
  }
}

/** No fresh access token could be minted — the user revoked the grant, or the
 *  refresh token expired. */
export class Ga4TokenError extends Error {
  constructor(
    message: string,
    public readonly cause?: unknown,
  ) {
    super(message);
    this.name = "Ga4TokenError";
  }
}

/** One account-level GA4 property from the Admin API `accountSummaries`. */
export type Ga4PropertySummary = {
  /** Numeric property id, e.g. "250784123" (the Data API wants the bare id). */
  propertyId: string;
  displayName: string;
  accountName: string;
};

/** A parsed `runReport` row: dimensions and metrics in request order, metrics
 *  as numbers ("" → 0, matching the API's absent-value convention). */
export type Ga4ReportRow = {
  dimensions: string[];
  metrics: number[];
};

export type Ga4RunReportRequest = {
  startDate: string;
  endDate: string;
  dimensions: string[];
  metrics: string[];
  /** Filter to specific dimension values, e.g. pagePath equality. */
  dimensionFilter?: {
    operator: string;
    dimension: string;
    values: string[];
  };
  limit?: number;
  offset?: number;
};

export type Ga4RunReportResponse = {
  rows: Ga4ReportRow[];
  /** Total row count for the request when the API reports it. */
  rowCount: number | null;
  /** Offset to pass as the next request's `offset`, when more rows exist. */
  nextPageOffset: number | null;
};

const accountSummariesSchema = z.object({
  accountSummaries: z
    .array(
      z.object({
        displayName: z.string().optional(),
        propertySummaries: z
          .array(
            z.object({
              property: z.string().min(1),
              displayName: z.string().optional(),
              propertyType: z.string().optional(),
            }),
          )
          .optional(),
      }),
    )
    .optional(),
  nextPageToken: z.string().optional(),
});

const runReportResponseSchema = z.object({
  dimensionHeaders: z.array(z.object({ name: z.string() })).optional(),
  metricHeaders: z
    .array(z.object({ name: z.string(), type: z.string() }))
    .optional(),
  rows: z
    .array(
      z.object({
        dimensionValues: z.array(z.object({ value: z.string() })).optional(),
        metricValues: z.array(z.object({ value: z.string() })).optional(),
      }),
    )
    .optional(),
  rowCount: z.number().int().optional(),
  nextPageToken: z.string().optional(),
});

function messageForStatus(status: number, body: string): string {
  if (status === 401 || status === 403) {
    return "Google Analytics denied access to this property (no viewer permission, or the connection was revoked).";
  }
  if (status === 429) {
    return "Google Analytics rate limit reached. Retry shortly.";
  }
  if (status === 404) {
    return "Google Analytics property not found. It may have been deleted.";
  }
  return `Google Analytics API error (${status}): ${body.slice(0, 300)}`;
}

function toNumber(value: string | undefined): number {
  if (value === undefined || value === "") return 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function propertyIdFromResourceName(resourceName: string): string | null {
  const match = /^properties\/(\d+)$/.exec(resourceName);
  return match?.[1] ?? null;
}

/** Free first-party Google Analytics client. Like the GSC client it does NOT
 *  meter credits — GA4 is first-party data with no per-call cost. Access tokens
 *  are minted (and auto-refreshed) by Better Auth from the connector's stored
 *  google-analytics grant. Uses the Data API v1beta REST surface directly (no
 *  SDK): the app already talks to GSC the same way. */
export function createGa4Client(opts: {
  userId: string;
  ga4AccountId?: string;
}) {
  async function getToken(): Promise<string> {
    let result: { accessToken?: string } | undefined;
    try {
      // Headerless call: getAccessToken trusts body.userId when no request
      // session is present, and auto-refreshes via the genericOAuth provider.
      result = await getAuth().api.getAccessToken({
        body: {
          providerId: GA4_OAUTH_PROVIDER_ID,
          userId: opts.userId,
          ...(opts.ga4AccountId ? { accountId: opts.ga4AccountId } : {}),
        },
      });
    } catch (error) {
      throw new Ga4TokenError(
        "Could not mint a Google Analytics access token (grant revoked or expired).",
        error,
      );
    }
    if (!result?.accessToken) {
      throw new Ga4TokenError(
        "Google Analytics returned no access token (grant revoked or expired).",
      );
    }
    return result.accessToken;
  }

  async function request<T>(
    url: string,
    init?: { method?: string; body?: unknown },
  ): Promise<T> {
    const token = await getToken();
    const hasBody = init?.body !== undefined;
    const response = await fetch(url, {
      method: init?.method ?? "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        ...(hasBody ? { "Content-Type": "application/json" } : {}),
      },
      body: hasBody ? JSON.stringify(init?.body) : undefined,
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Ga4ApiError(
        response.status,
        messageForStatus(response.status, body),
        body,
      );
    }
    return (await response.json()) as T;
  }

  async function getUserInfoEmail(): Promise<string | null> {
    const data = await request<{ email?: unknown }>(GOOGLE_USERINFO_URL);
    return typeof data.email === "string" ? data.email : null;
  }

  /** Admin API `accountSummaries` — every GA4 property the grant can read. */
  async function listProperties(): Promise<Ga4PropertySummary[]> {
    const properties: Ga4PropertySummary[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_ACCOUNT_SUMMARY_PAGES; page += 1) {
      const url = new URL(`${GA4_ADMIN_API_BASE}/accountSummaries`);
      url.searchParams.set("pageSize", String(ACCOUNT_SUMMARIES_PAGE_SIZE));
      url.searchParams.set("includeAllPropertyTypes", "false");
      if (pageToken) url.searchParams.set("pageToken", pageToken);

      const data = accountSummariesSchema.parse(
        await request<unknown>(url.toString()),
      );
      for (const account of data.accountSummaries ?? []) {
        for (const property of account.propertySummaries ?? []) {
          const propertyId = propertyIdFromResourceName(property.property);
          if (!propertyId) continue;
          properties.push({
            propertyId,
            displayName: property.displayName ?? propertyId,
            accountName: account.displayName ?? "",
          });
        }
      }

      pageToken = data.nextPageToken;
      if (!pageToken) break;
    }
    return properties;
  }

  /** Data API `properties.runReport`. `propertyId` is the bare numeric id. */
  async function runReport(
    propertyId: string,
    report: Ga4RunReportRequest,
  ): Promise<Ga4RunReportResponse> {
    const data = runReportResponseSchema.parse(
      await request<unknown>(
        `${GA4_DATA_API_BASE}/properties/${encodeURIComponent(propertyId)}:runReport`,
        { method: "POST", body: buildRunReportBody(report) },
      ),
    );

    const dimensionCount = data.dimensionHeaders?.length ?? 0;
    const rows: Ga4ReportRow[] = (data.rows ?? []).map((row) => ({
      dimensions: (row.dimensionValues ?? []).map((value) => value.value),
      metrics: (row.metricValues ?? []).map((value) => toNumber(value.value)),
    }));
    // Defensive: a row shorter than the header list would silently shift
    // metric columns, so drop malformed rows instead of misreporting.
    const wellFormed = rows.filter(
      (row) =>
        row.dimensions.length >= dimensionCount && row.metrics.length > 0,
    );

    const nextPageOffset = data.nextPageToken
      ? Number(data.nextPageToken) || null
      : null;

    return {
      rows: wellFormed,
      rowCount: data.rowCount ?? null,
      nextPageOffset,
    };
  }

  return { getUserInfoEmail, listProperties, runReport };
}
