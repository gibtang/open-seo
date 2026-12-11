import type { InventoryRow } from "@/server/features/inventory/repositories/InventoryRepository";
import type { LifecycleDataAvailability } from "@/shared/lifecycle";
import type {
  LifecycleUrlFacts,
  LifecycleVerdictResult,
} from "@/server/features/lifecycle/verdictEngine";
import type { Ga4AnnualWindow } from "@/server/features/lifecycle/services/ga4AnnualWindow";

/**
 * Per-URL fact building for the lifecycle verdict engine: collapses inventory
 * rows plus GSC/GA4 lookups into the pure engine's input shape.
 */

export type LifecycleSourceStatus = {
  available: boolean;
  detail: string | null;
};

export type LifecycleGenerationResult = {
  evaluated: number;
  verdictCounts: Record<string, number>;
  insertedRecommendations: number;
  sources: {
    crawl: LifecycleSourceStatus;
    gsc: LifecycleSourceStatus;
    ga4: LifecycleSourceStatus;
  };
  /** 365-day GA4 per-URL collection (issue #2 monthly audit), null unless
   *  requested. Unverified — never zero — when GA4 can't serve the window. */
  ga4Annual: Ga4AnnualWindow | null;
  verdicts: LifecycleVerdictResult[];
};

function pathOf(url: string): string | null {
  try {
    return new URL(url).pathname;
  } catch {
    return null;
  }
}

function ageDaysSince(dateIso: string | null): number | null {
  if (!dateIso) return null;
  const parsed = Date.parse(dateIso);
  if (Number.isNaN(parsed)) return null;
  return Math.max(0, Math.floor((Date.now() - parsed) / 86_400_000));
}
export function sumGa4Rows(rows: Array<Record<string, string | number>>): Map<
  string,
  {
    sessions: number;
    screenPageViews: number;
    engagedSessions: number;
    keyEvents: number;
  }
> {
  const out = new Map<
    string,
    {
      sessions: number;
      screenPageViews: number;
      engagedSessions: number;
      keyEvents: number;
    }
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

export function buildFacts(
  row: InventoryRow,
  context: {
    crawlStatus: LifecycleSourceStatus;
    gscStatus: LifecycleSourceStatus;
    currentByUrl: Map<string, { clicks: number; impressions: number }>;
    previousByUrl: Map<string, { clicks: number; impressions: number }>;
    queriesByUrl: Map<string, LifecycleUrlFacts["gsc"]["queries"]>;
    cannibalisationByUrl: Map<
      string,
      Array<{
        query: string;
        winnerUrl: string;
        winnerClicks: number;
        myClicks: number;
      }>
    >;
    ga4Status: LifecycleSourceStatus;
    ga4ByPath: Map<
      string,
      {
        sessions: number;
        screenPageViews: number;
        engagedSessions: number;
        keyEvents: number;
      }
    >;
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
  const gscCurrent =
    gscAvailability === "verified"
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
      duplicateUrls:
        (row as InventoryRow & { duplicateUrls?: string[] }).duplicateUrls ??
        [],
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
