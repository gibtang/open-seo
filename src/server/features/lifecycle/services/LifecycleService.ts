import {
  Ga4NotConnectedError,
  Ga4Service,
} from "@/server/features/ga4/services/Ga4Service";

import { GA4_URL_METRIC_SET } from "@/server/features/ga4/ga4Report";
import {
  GscNotConnectedError,
  GscService,
} from "@/server/features/gsc/services/GscService";
import { InventoryService } from "@/server/features/inventory/services/InventoryService";
import {
  LifecycleRecommendationRepository,
  type LifecycleRecommendationRow,
} from "@/server/features/lifecycle/repositories/LifecycleRecommendationRepository";
import { collectGa4AnnualWindow } from "@/server/features/lifecycle/services/ga4AnnualWindow";
import {
  buildFacts,
  sumGa4Rows,
  type LifecycleGenerationResult,
  type LifecycleSourceStatus,
} from "@/server/features/lifecycle/services/lifecycleFacts";
import {
  classifyUrl,
  detectCannibalisation,
  type LifecycleUrlFacts,
} from "@/server/features/lifecycle/verdictEngine";

// The two trailing/previous GSC+GA4 windows the lifecycle rules compare
// (issue #2: 90-day windows; the previous window gives decay its baseline).
const WINDOW_DAYS = 90;
// GSC reporting data trails ~3 days; GA4 by roughly one.
const GSC_LAG_DAYS = 3;

const GSC_PAGE_ROW_LIMIT = 5_000;
const GSC_QUERY_PAGE_ROW_LIMIT = 5_000;

type LifecycleSourceStatus = {
  available: boolean;
  detail: string | null;
};

type LifecycleGenerationResult = {
  evaluated: number;
  verdictCounts: Record<string, number>;
  insertedRecommendations: number;
  sources: {
    crawl: LifecycleSourceStatus;
    gsc: LifecycleSourceStatus;
    ga4: LifecycleSourceStatus;
  };
  verdicts: LifecycleVerdictResult[];
};

function isoDaysAgo(days: number, lagDays: number): string {
  const end = new Date();
  end.setUTCDate(end.getUTCDate() - lagDays);
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - days);
  return start.toISOString().slice(0, 10);
}

function isoEnd(lagDays: number): string {
  const end = new Date();
  end.setUTCDate(end.getUTCDate() - lagDays);
  return end.toISOString().slice(0, 10);
}

export const LifecycleService = {
  /** Generate per-URL lifecycle verdicts from inventory + GSC + GA4, writing
   *  open recommendations for every non-KEEP verdict (idempotent on the
   *  pending unique index) unless `collectOnly` is set. Purely advisory:
   *  nothing destructive runs here or anywhere else in the app.
   *  `includeAnnualWindow` additionally collects the 365-day GA4 per-URL
   *  window the monthly portfolio audit calls for (issue #2); when GA4 is
   *  disconnected or the property's retention is shorter, the window is
   *  reported `unverified` — never zero. */
  async generate(input: {
    projectId: string;
    organizationId: string;
    runId?: string | null;
    collectOnly?: boolean;
    includeAnnualWindow?: boolean;
  }): Promise<LifecycleGenerationResult> {
    // --- crawl / inventory -------------------------------------------------
    const sync = await InventoryService.syncFromLatestAudit({
      projectId: input.projectId,
      organizationId: input.organizationId,
    });
    const crawlStatus: LifecycleSourceStatus = sync.auditId
      ? { available: true, detail: null }
      : {
          available: false,
          detail:
            "No completed site audit for this project yet — crawl facts unverified.",
        };
    const inventory = await InventoryService.listWithDuplicates(
      input.projectId,
    );

    if (inventory.length === 0) {
      return {
        evaluated: 0,
        verdictCounts: {},
        insertedRecommendations: 0,
        sources: {
          crawl: crawlStatus,
          gsc: { available: false, detail: null },
          ga4: { available: false, detail: null },
        },
        ga4Annual: input.includeAnnualWindow
          ? await collectGa4AnnualWindow({
              projectId: input.projectId,
              ga4Available: false,
            })
          : null,
        verdicts: [],
      };
    }

    // --- GSC windows -------------------------------------------------------
    const gscStatus: LifecycleSourceStatus = { available: true, detail: null };
    const gscCurrentUrlRows: Array<{
      keys?: string[];
      clicks: number;
      impressions: number;
    }> = [];
    const gscPreviousUrlRows: Array<{
      keys?: string[];
      clicks: number;
      impressions: number;
    }> = [];
    let gscQueryPageRows: Array<{
      keys?: string[];
      clicks: number;
      impressions: number;
      position: number;
    }> = [];
    try {
      const currentStart = isoDaysAgo(WINDOW_DAYS, GSC_LAG_DAYS);
      const currentEnd = isoEnd(GSC_LAG_DAYS);
      const previousEnd = isoDaysAgo(1, GSC_LAG_DAYS + 1);
      const previousStart = isoDaysAgo(WINDOW_DAYS * 2, GSC_LAG_DAYS + 1);

      const [currentPages, previousPages, queryPages] = await Promise.all([
        GscService.getPerformance({
          projectId: input.projectId,
          startDate: currentStart,
          endDate: currentEnd,
          dimensions: ["page"],
          rowLimit: GSC_PAGE_ROW_LIMIT,
        }),
        GscService.getPerformance({
          projectId: input.projectId,
          startDate: previousStart,
          endDate: previousEnd,
          dimensions: ["page"],
          rowLimit: GSC_PAGE_ROW_LIMIT,
        }),
        GscService.getPerformance({
          projectId: input.projectId,
          startDate: currentStart,
          endDate: currentEnd,
          dimensions: ["query", "page"],
          rowLimit: GSC_QUERY_PAGE_ROW_LIMIT,
        }),
      ]);
      gscCurrentUrlRows.push(...currentPages.rows);
      gscPreviousUrlRows.push(...previousPages.rows);
      gscQueryPageRows = queryPages.rows;
    } catch (error) {
      const expected = error instanceof GscNotConnectedError;
      gscStatus.available = false;
      gscStatus.detail = expected
        ? "Search Console is not connected — GSC data unverified."
        : "Search Console query failed — GSC data unverified.";
    }

    const currentByUrl = new Map<
      string,
      { clicks: number; impressions: number }
    >();
    for (const row of gscCurrentUrlRows) {
      const page = row.keys?.[0];
      if (!page) continue;
      currentByUrl.set(page, {
        clicks: (currentByUrl.get(page)?.clicks ?? 0) + row.clicks,
        impressions:
          (currentByUrl.get(page)?.impressions ?? 0) + row.impressions,
      });
    }
    const previousByUrl = new Map<
      string,
      { clicks: number; impressions: number }
    >();
    for (const row of gscPreviousUrlRows) {
      const page = row.keys?.[0];
      if (!page) continue;
      previousByUrl.set(page, {
        clicks: (previousByUrl.get(page)?.clicks ?? 0) + row.clicks,
        impressions:
          (previousByUrl.get(page)?.impressions ?? 0) + row.impressions,
      });
    }

    // Per-URL query rows (top queries each page ranks for) and the
    // cannibalisation scan keyed by ABSOLUTE URL (GSC page rows are absolute).
    const queriesByUrl = new Map<string, LifecycleUrlFacts["gsc"]["queries"]>();
    for (const row of gscQueryPageRows) {
      const query = row.keys?.[0];
      const page = row.keys?.[1];
      if (!query || !page) continue;
      const list = queriesByUrl.get(page) ?? [];
      if (list.length < 25) {
        list.push({
          query,
          clicks: row.clicks,
          impressions: row.impressions,
          position: row.position,
        });
      }
      queriesByUrl.set(page, list);
    }
    const cannibalisationByUrl = detectCannibalisation(
      gscQueryPageRows
        .map((row) => ({
          query: row.keys?.[0] ?? "",
          page: row.keys?.[1] ?? "",
          clicks: row.clicks,
          impressions: row.impressions,
          position: row.position,
        }))
        .filter((row) => row.query !== "" && row.page !== ""),
    );

    // --- GA4 metrics -------------------------------------------------------
    const ga4Status: LifecycleSourceStatus = { available: true, detail: null };
    let ga4ByPath = new Map<
      string,
      {
        sessions: number;
        screenPageViews: number;
        engagedSessions: number;
        keyEvents: number;
      }
    >();
    try {
      const current = await Ga4Service.getReport({
        projectId: input.projectId,
        startDate: isoDaysAgo(WINDOW_DAYS, 1),
        endDate: isoEnd(1),
        dimensions: ["pagePath"],
        metrics: [...GA4_URL_METRIC_SET],
        rowLimit: 25_000,
      });
      ga4ByPath = sumGa4Rows(current.rows);
    } catch (error) {
      ga4Status.available = false;
      ga4Status.detail =
        error instanceof Ga4NotConnectedError
          ? "Google Analytics is not connected — GA4 data unverified."
          : "Google Analytics query failed — GA4 data unverified.";
    }

    // --- GA4 annual (365-day) window (optional collection) -----------------
    const ga4Annual = input.includeAnnualWindow
      ? await collectGa4AnnualWindow({
          projectId: input.projectId,
          ga4Available: ga4Status.available,
        })
      : null;

    // --- Verdicts ----------------------------------------------------------
    const verdictCounts: Record<string, number> = {};
    const verdicts: LifecycleGenerationResult["verdicts"] = [];
    let inserted = 0;

    for (const row of inventory) {
      const facts = buildFacts(row, {
        crawlStatus,
        gscStatus,
        currentByUrl,
        previousByUrl,
        queriesByUrl,
        cannibalisationByUrl,
        ga4Status,
        ga4ByPath,
      });
      const result = classifyUrl(facts);
      verdicts.push(result);
      verdictCounts[result.verdict] = (verdictCounts[result.verdict] ?? 0) + 1;

      if (result.verdict !== "KEEP" && !input.collectOnly) {
        const insertedRow =
          await LifecycleRecommendationRepository.insertPending({
            projectId: input.projectId,
            organizationId: input.organizationId,
            url: row.url,
            verdict: result.verdict,
            requiresApproval: result.requiresApproval,
            destructiveAction: result.destructiveAction,
            proposedAction: result.proposedAction,
            signals: {
              signals: result.signals,
              dataAvailability: result.dataAvailability,
              gsc: {
                current: facts.gsc.current,
                previous: facts.gsc.previous,
              },
              ga4:
                facts.ga4.available === "verified" ? facts.ga4 : "unverified",
            },
            runId: input.runId ?? null,
          });
        if (insertedRow) inserted += 1;
      }
    }

    return {
      evaluated: inventory.length,
      verdictCounts,
      insertedRecommendations: inserted,
      sources: {
        crawl: crawlStatus,
        gsc: gscStatus,
        ga4: ga4Status,
      },
      ga4Annual,
      verdicts,
    };
  },

  async listRecommendations(input: {
    projectId: string;
    status?: LifecycleRecommendationRow["status"];
    limit?: number;
  }) {
    return LifecycleRecommendationRepository.listByProject(input.projectId, {
      status: input.status,
      limit: input.limit,
    });
  },

  async countsByStatus(projectId: string) {
    return LifecycleRecommendationRepository.countsByStatus(projectId);
  },
};

function sumGa4Rows(
  rows: Array<Record<string, string | number>>,
): Map<string, { sessions: number; screenPageViews: number; engagedSessions: number; keyEvents: number }> {
  const out = new Map<
    string,
    { sessions: number; screenPageViews: number; engagedSessions: number; keyEvents: number }
  >();
  for (const row of rows) {
    const path = row.pagePath;
    if (typeof path !== "string") continue;
    const current = out.get(path) ?? {
      sessions: 0,
      screenPageViews: 0,
      engagedSessions: 0,
      keyEvents: 0,
    };
    current.sessions += typeof row.sessions === "number" ? row.sessions : 0;
    current.screenPageViews +=
      typeof row.screenPageViews === "number" ? row.screenPageViews : 0;
    current.engagedSessions +=
      typeof row.engagedSessions === "number" ? row.engagedSessions : 0;
    current.keyEvents += typeof row.keyEvents === "number" ? row.keyEvents : 0;
    out.set(path, current);
  }
  return out;
}

function buildFacts(
  row: InventoryRow,
  context: {
    crawlStatus: LifecycleSourceStatus;
    gscStatus: LifecycleSourceStatus;
    currentByUrl: Map<string, { clicks: number; impressions: number }>;
    previousByUrl: Map<string, { clicks: number; impressions: number }>;
    queriesByUrl: Map<string, LifecycleUrlFacts["gsc"]["queries"]>;
    cannibalisationByUrl: Map<
      string,
      Array<{ query: string; winnerUrl: string; winnerClicks: number; myClicks: number }>
    >;
    ga4Status: LifecycleSourceStatus;
    ga4ByPath: Map<string, { sessions: number; screenPageViews: number; engagedSessions: number; keyEvents: number }>;
  },
): LifecycleUrlFacts {
  const gscAvailability: LifecycleDataAvailability = context.gscStatus.available
    ? "verified"
    : "unverified";
  const ga4Availability: LifecycleDataAvailability = context.ga4Status.available
    ? "verified"
    : "unverified";
  const crawlAvailability: LifecycleDataAvailability =
    context.crawlStatus.available && row.statusCode !== null
      ? "verified"
      : "unverified";
  const gscCurrent = gscAvailability === "verified"
    ? (context.currentByUrl.get(row.url) ?? { clicks: 0, impressions: 0 })
    : { clicks: 0, impressions: 0 };
  const gscPrevious =
    gscAvailability === "verified"
      ? (context.previousByUrl.get(row.url) ?? { clicks: 0, impressions: 0 })
      : null;
  const path = pathOf(row.url);
  const ga4 =
    ga4Availability === "verified" && path
      ? (context.ga4ByPath.get(path) ?? {
          sessions: 0,
          engagedSessions: 0,
          keyEvents: 0,
          screenPageViews: 0,
        })
      : { sessions: 0, engagedSessions: 0, keyEvents: 0, screenPageViews: 0 };

  return {
    url: row.url,
    ageDays: ageDaysSince(row.publishedAt ?? row.firstSeenAt),
    audit: {
      available: crawlAvailability,
      statusCode: row.statusCode,
      fetchClass: row.fetchClass,
      isIndexable: row.isIndexable,
      canonicalUrl: row.canonicalUrl,
      wordCount: row.wordCount,
      internalLinkCount: row.internalLinkCount,
      contentHash: null,
      duplicateUrls: (row as InventoryRow & { duplicateUrls?: string[] })
        .duplicateUrls ?? [],
    },
    gsc: {
      available: gscAvailability,
      current: gscCurrent,
      previous: gscPrevious,
      queries: context.queriesByUrl.get(row.url) ?? [],
      cannibalisation: context.cannibalisationByUrl.get(row.url) ?? [],
    },
    ga4: {
      available: ga4Availability,
      sessions: ga4.sessions,
      engagedSessions: ga4.engagedSessions,
      keyEvents: ga4.keyEvents,
    },
  };
}
