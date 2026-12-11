import { Ga4Service } from "@/server/features/ga4/services/Ga4Service";
import { Ga4ApiError } from "@/server/lib/ga4Client";

export type Ga4AnnualWindow = {
  available: boolean;
  detail: string | null;
  urlCount: number;
  rows: Array<{
    path: string;
    sessions: number;
    screenPageViews: number;
    keyEvents: number;
  }>;
};

function toRow(row: Record<string, string | number>): {
  path: string;
  sessions: number;
  screenPageViews: number;
  keyEvents: number;
} | null {
  if (typeof row.pagePath !== "string" || row.pagePath === "") return null;
  return {
    path: row.pagePath,
    sessions: typeof row.sessions === "number" ? row.sessions : 0,
    screenPageViews:
      typeof row.screenPageViews === "number" ? row.screenPageViews : 0,
    keyEvents: typeof row.keyEvents === "number" ? row.keyEvents : 0,
  };
}

/** Collect the 365-day GA4 per-URL window the monthly portfolio audit calls
 *  for (issue #2). Never fabricates readings: when GA4 is disconnected, the
 *  query fails, or the property's retention is shorter than a year, the
 *  window is reported `unverified` with the reason — never zero. Rows are
 *  capped at the top 200 pages by views to bound the stored run payload. */
export async function collectGa4AnnualWindow(input: {
  projectId: string;
  ga4Available: boolean;
}): Promise<Ga4AnnualWindow> {
  if (!input.ga4Available) {
    return {
      available: false,
      detail: "365-day GA4 window unverified: GA4 is not connected.",
      urlCount: 0,
      rows: [],
    };
  }

  try {
    const start = new Date();
    start.setUTCDate(start.getUTCDate() - 366);
    const startIso = start.toISOString().slice(0, 10);
    const end = new Date();
    end.setUTCDate(end.getUTCDate() - 1);
    const endIso = end.toISOString().slice(0, 10);

    const report = await Ga4Service.getReport({
      projectId: input.projectId,
      startDate: startIso,
      endDate: endIso,
      dimensions: ["pagePath"],
      metrics: ["sessions", "screenPageViews", "keyEvents"],
      rowLimit: 25_000,
    });
    const rows = report.rows
      .map(toRow)
      .filter((row) => row !== null)
      .toSorted((a, b) => b.screenPageViews - a.screenPageViews)
      .slice(0, 200);
    return {
      available: true,
      detail: null,
      urlCount: report.rows.length,
      rows,
    };
  } catch (error) {
    return {
      available: false,
      detail: `365-day GA4 window unverified: ${
        error instanceof Ga4ApiError
          ? error.message
          : error instanceof Error
            ? error.message
            : "Google Analytics query failed."
      } (property retention may be shorter than 365 days.)`,
      urlCount: 0,
      rows: [],
    };
  }
}
