import { describe, expect, it } from "vitest";
import {
  buildGa4ReportRequest,
  buildRunReportBody,
  resolveGa4DateRange,
  toGa4NamedRows,
  GA4_URL_METRIC_SET,
} from "@/server/features/ga4/ga4Report";
import type { Ga4RunReportResponse } from "@/server/lib/ga4Client";

const TODAY = new Date("2026-12-11T12:00:00Z");

describe("resolveGa4DateRange", () => {
  it("explicit dates pass through untouched", () => {
    expect(
      resolveGa4DateRange(
        { startDate: "2026-01-01", endDate: "2026-01-31" },
        TODAY,
      ),
    ).toEqual({ startDate: "2026-01-01", endDate: "2026-01-31" });
  });

  it("convenience ranges end yesterday (GA4 ~1 day lag)", () => {
    const { startDate, endDate } = resolveGa4DateRange(
      { dateRange: "last_90_days" },
      TODAY,
    );
    expect(endDate).toBe("2026-12-10");
    expect(startDate).toBe("2026-09-11");
  });

  it("defaults to last 28 days", () => {
    const { startDate, endDate } = resolveGa4DateRange({}, TODAY);
    expect(endDate).toBe("2026-12-10");
    expect(startDate).toBe("2026-11-12");
  });
});

describe("buildGa4ReportRequest", () => {
  it("defaults to per-URL pagePath rows with the URL metric set", () => {
    const request = buildGa4ReportRequest({ projectId: "p1" }, TODAY);
    expect(request.dimensions).toEqual(["pagePath"]);
    expect(request.metrics).toEqual([...GA4_URL_METRIC_SET]);
    expect(request.limit).toBe(1_000);
    expect(request.dimensionFilter).toBeUndefined();
  });

  it("filters the first dimension when dimensionValues are given", () => {
    const request = buildGa4ReportRequest(
      {
        projectId: "p1",
        dimensionValues: ["/a", "/b"],
        dateRange: "last_7_days",
      },
      TODAY,
    );
    expect(request.dimensionFilter).toEqual({
      operator: "in",
      dimension: "pagePath",
      values: ["/a", "/b"],
    });
  });

  it("clamps the row limit to the API max", () => {
    const request = buildGa4ReportRequest(
      { projectId: "p1", rowLimit: 999_999 },
      TODAY,
    );
    expect(request.limit).toBe(250_000);
  });
});

describe("toGa4NamedRows", () => {
  const request = buildGa4ReportRequest({ projectId: "p1" }, TODAY);

  it("keys rows by dimension/metric name instead of column order", () => {
    const response: Ga4RunReportResponse = {
      rows: [{ dimensions: ["/guide"], metrics: [10, 15, 8, 0.8, 2] }],
      rowCount: 1,
      nextPageOffset: null,
    };
    const rows = toGa4NamedRows(request, response);
    expect(rows).toEqual([
      {
        pagePath: "/guide",
        sessions: 10,
        screenPageViews: 15,
        engagedSessions: 8,
        engagementRate: 0.8,
        keyEvents: 2,
      },
    ]);
  });

  it("drops rows shorter than the requested columns", () => {
    const response: Ga4RunReportResponse = {
      rows: [{ dimensions: ["/x"], metrics: [1] }],
      rowCount: 1,
      nextPageOffset: null,
    };
    expect(toGa4NamedRows(request, response)).toEqual([]);
  });
});

describe("buildRunReportBody", () => {
  it("maps to the Data API v1beta wire shape", () => {
    const body = buildRunReportBody({
      startDate: "2026-09-11",
      endDate: "2026-12-10",
      dimensions: ["pagePath"],
      metrics: [...GA4_URL_METRIC_SET],
      limit: 100,
    });
    expect(body).toEqual({
      dateRanges: [{ startDate: "2026-09-11", endDate: "2026-12-10" }],
      dimensions: [{ name: "pagePath" }],
      metrics: GA4_URL_METRIC_SET.map((name) => ({ name })),
      keepEmptyRows: false,
      limit: "100",
    });
  });

  it("expresses a dimension filter as an inList filter", () => {
    const body = buildRunReportBody({
      startDate: "2026-09-11",
      endDate: "2026-12-10",
      dimensions: ["pagePath"],
      metrics: ["sessions"],
      dimensionFilter: { operator: "in", dimension: "pagePath", values: ["/a"] },
      dimensionFilter: {
        operator: "in",
        dimension: "pagePath",
        values: ["/a"],
      },
    });
    expect(body.dimensionFilter).toEqual({
      filter: { fieldName: "pagePath", inList: { values: ["/a"] } },
    });
  });
});
