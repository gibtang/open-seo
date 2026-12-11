/**
 * Pure content-lifecycle verdict engine (issues #1/#2).
 *
 * Input: per-URL facts gathered from the URL inventory (latest crawl), GSC
 * windows, optional GA4 metrics, and the cannibalisation scan. Output: one
 * verdict per URL with its signals, data-availability marks, and — for
 * destructive verdicts — the required human-approval state.
 *
 * Hard rules (from the portfolio policy):
 * - Never recommend deletion from age or zero traffic alone. PRUNE requires a
 *   real decayed-demand signal (a meaningful click base that collapsed) AND a
 *   verified "no conversions" reading; unverified GA4 downgrades PRUNE to
 *   INVESTIGATE.
 * - Unavailable sources are recorded as "unverified", never as zero.
 * - Nothing here performs any destructive action; it only labels a
 *   recommendation for a human to approve, reject, or dismiss.
 */
import {
  destructiveActionFor,
  requiresHumanApproval,
  type LifecycleDataAvailability,
  type LifecycleDestructiveAction,
  type LifecycleVerdict,
} from "@/shared/lifecycle";

export type LifecycleGscWindow = { clicks: number; impressions: number };

export type LifecycleUrlFacts = {
  url: string;
  /** Days since first seen in the inventory (or since publish, when known). */
  ageDays: number | null;
  audit: {
    available: LifecycleDataAvailability;
    statusCode: number | null;
    fetchClass: "ok" | "blocked" | "error" | null;
    isIndexable: boolean | null;
    canonicalUrl: string | null;
    wordCount: number | null;
    internalLinkCount: number | null;
    /** Exact duplicate-content group (same body hash), when detected. */
    contentHash: string | null;
    duplicateUrls: string[];
  };
  gsc: {
    available: LifecycleDataAvailability;
    /** Trailing window (e.g. last 90 days). */
    current: LifecycleGscWindow;
    /** The equally long window before it; null when history doesn't cover it. */
    previous: LifecycleGscWindow | null;
    /** Queries this URL ranks for (already filtered to real impressions). */
    queries: Array<{
      query: string;
      clicks: number;
      impressions: number;
      position: number;
    }>;
    /** Queries where ANOTHER page of the same site outranks this URL. */
    cannibalisation: Array<{
      query: string;
      winnerUrl: string;
      winnerClicks: number;
      myClicks: number;
    }>;
  };
  ga4: {
    available: LifecycleDataAvailability;
    sessions: number;
    engagedSessions: number;
    keyEvents: number;
  };
};

export type LifecycleVerdictSignal = {
  type:
    | "crawl_error"
    | "blocked"
    | "canonicalized"
    | "noindex"
    | "strong_decay"
    | "moderate_decay"
    | "growth"
    | "cannibalisation"
    | "duplicate_content"
    | "thin_content"
    | "stale"
    | "conversions_present"
    | "young_page"
    | "insufficient_data";
  detail: string;
};

export type LifecycleVerdictResult = {
  url: string;
  verdict: LifecycleVerdict;
  requiresApproval: boolean;
  destructiveAction: LifecycleDestructiveAction;
  proposedAction: string | null;
  signals: LifecycleVerdictSignal[];
  dataAvailability: {
    crawl: LifecycleDataAvailability;
    gsc: LifecycleDataAvailability;
    ga4: LifecycleDataAvailability;
  };
};

// Decay thresholds, expressed against the PREVIOUS window's click base so a
// page that never had demand (zero-from-zero) can never decay into PRUNE.
const STRONG_DECAY_PREVIOUS_CLICKS = 30;
const STRONG_DECAY_RATIO = 0.2; // current <= 20% of previous
const MODERATE_DECAY_PREVIOUS_CLICKS = 10;
const MODERATE_DECAY_RATIO = 0.5; // current <= 50% of previous
// PRUNE additionally demands verified zero conversions and real age: the
// demand actually moved elsewhere or disappeared.
const PRUNE_MIN_AGE_DAYS = 180;
// Thin-content bar for UPDATE: crawling ranks but the page barely answers.
const THIN_CONTENT_WORDS = 300;
const THIN_CONTENT_MAX_POSITION = 20;
// Staleness: old page with decaying-but-not-collapsed clicks.
const STALE_AGE_DAYS = 365;
// Cannibalisation: the query must carry real demand on both pages before we
// call it overlap.
const CANNIBALISATION_MIN_IMPRESSIONS = 10;

type DecayStatus =
  | "insufficient"
  | "collapsed"
  | "decaying"
  | "stable"
  | "growing";

/** Compare the trailing window against the preceding one. "insufficient" when
 *  there is no previous window (the caller can't claim decay from one data
 *  point). */
export function classifyDecay(
  current: LifecycleGscWindow,
  previous: LifecycleGscWindow | null,
): { status: DecayStatus; ratio: number | null } {
  if (!previous) return { status: "insufficient", ratio: null };
  const ratio = previous.clicks > 0 ? current.clicks / previous.clicks : null;
  if (
    previous.clicks >= STRONG_DECAY_PREVIOUS_CLICKS &&
    ratio !== null &&
    ratio <= STRONG_DECAY_RATIO
  ) {
    return { status: "collapsed", ratio };
  }
  if (
    previous.clicks >= MODERATE_DECAY_PREVIOUS_CLICKS &&
    ratio !== null &&
    ratio <= MODERATE_DECAY_RATIO
  ) {
    return { status: "decaying", ratio };
  }
  if (ratio === null) return { status: "stable", ratio };
  if (current.clicks > previous.clicks) return { status: "growing", ratio };
  return { status: "stable", ratio };
}

/** Scan GSC query×page rows for cannibalisation: queries where two or more
 *  pages carry real impressions. Returns, per URL, the queries where that URL
 *  is outranked by a sibling page (the winner has more clicks; ties break by
 *  impressions). */
export function detectCannibalisation(
  rows: Array<{
    query: string;
    page: string;
    clicks: number;
    impressions: number;
    position: number;
  }>,
): Map<string, LifecycleUrlFacts["gsc"]["cannibalisation"]> {
  const byQuery = new Map<
    string,
    Array<{
      page: string;
      clicks: number;
      impressions: number;
      position: number;
    }>
  >();
  for (const row of rows) {
    if (row.impressions < CANNIBALISATION_MIN_IMPRESSIONS) continue;
    const list = byQuery.get(row.query) ?? [];
    list.push({
      page: row.page,
      clicks: row.clicks,
      impressions: row.impressions,
      position: row.position,
    });
    byQuery.set(row.query, list);
  }

  const out = new Map<string, LifecycleUrlFacts["gsc"]["cannibalisation"]>();
  for (const [query, pages] of byQuery) {
    if (pages.length < 2) continue;
    const winner = [...pages].toSorted(
      (a, b) =>
        b.clicks - a.clicks ||
        b.impressions - a.impressions ||
        a.position - b.position,
    )[0];
    for (const page of pages) {
      if (page.page === winner.page) continue;
      if (page.clicks >= winner.clicks) continue;
      const entry = {
        query,
        winnerUrl: winner.page,
        winnerClicks: winner.clicks,
        myClicks: page.clicks,
      };
      const existing = out.get(page.page) ?? [];
      existing.push(entry);
      out.set(page.page, existing);
    }
  }
  return out;
}

/** Crawl-fault gate: anything that makes content-quality verdicts meaningless.
 *  Returns the blocking verdict, or null when the crawl facts are sound. */
function crawlFaultVerdict(
  facts: LifecycleUrlFacts,
  signals: LifecycleVerdictSignal[],
): LifecycleVerdict | null {
  if (facts.audit.available === "unverified") {
    signals.push({
      type: "insufficient_data",
      detail: "No crawl data for this URL yet — run a site audit first.",
    });
    return "INVESTIGATE";
  }
  if (facts.audit.fetchClass === "blocked") {
    signals.push({
      type: "blocked",
      detail: "Fetch was blocked (WAF/bot challenge) — crawl coverage unknown.",
    });
    return "INVESTIGATE";
  }
  if (
    facts.audit.fetchClass === "error" ||
    (facts.audit.statusCode !== null && facts.audit.statusCode >= 400) ||
    facts.audit.statusCode === 0
  ) {
    signals.push({
      type: "crawl_error",
      detail: `Crawl returned status ${facts.audit.statusCode ?? "unknown"} — broken or removed?`,
    });
    return "INVESTIGATE";
  }
  if (facts.audit.isIndexable === false) {
    signals.push({
      type: "noindex",
      detail: "Page is not indexable (robots/noindex/canonical).",
    });
    return "INVESTIGATE";
  }
  return null;
}

/** The one decision function. Order matters: crawl faults and canonical
 *  questions come first, destructive candidates next, then improvement and
 *  keep paths. Every branch records its evidence. */
export function classifyUrl(
  facts: LifecycleUrlFacts,
): LifecycleVerdictResult {
export function classifyUrl(facts: LifecycleUrlFacts): LifecycleVerdictResult {
  const signals: LifecycleVerdictSignal[] = [];
  const availability = {
    crawl: facts.audit.available,
    gsc: facts.gsc.available,
    ga4: facts.ga4.available,
  };

  const finish = (
    verdict: LifecycleVerdict,
    proposedAction: string | null = null,
  ): LifecycleVerdictResult => ({
    url: facts.url,
    verdict,
    requiresApproval: requiresHumanApproval(verdict),
    destructiveAction: destructiveActionFor(verdict),
    proposedAction,
    signals,
    dataAvailability: availability,
  });

  // --- Crawl-first facts -------------------------------------------------
  const crawlFault = crawlFaultVerdict(facts, signals);
  if (crawlFault) return finish(crawlFault);

  // --- Demand signals ----------------------------------------------------
  const decay = classifyDecay(facts.gsc.current, facts.gsc.previous);
  if (decay.status === "collapsed") {
    signals.push({
      type: "strong_decay",
      detail: `Clicks fell from ${facts.gsc.previous?.clicks ?? 0} to ${facts.gsc.current.clicks} in the trailing window.`,
    });
  } else if (decay.status === "decaying") {
    signals.push({
      type: "moderate_decay",
      detail: `Clicks fell from ${facts.gsc.previous?.clicks ?? 0} to ${facts.gsc.current.clicks} in the trailing window.`,
    });
  } else if (decay.status === "growing") {
    signals.push({
      type: "growth",
      detail: `Clicks rose from ${facts.gsc.previous?.clicks ?? 0} to ${facts.gsc.current.clicks}.`,
    });
  }

  const hasConversions =
    facts.ga4.available === "verified" && facts.ga4.keyEvents > 0;
  if (hasConversions) {
    signals.push({
      type: "conversions_present",
      detail: `${facts.ga4.keyEvents} key events recorded in GA4 for this URL.`,
    });
  }

  const cannibalisation = facts.gsc.cannibalisation;
  if (cannibalisation.length > 0) {
    signals.push({
      type: "cannibalisation",
      detail: `Outranked by sibling pages on ${cannibalisation.length} query overlap(s), e.g. "${cannibalisation[0].query}" (winner: ${cannibalisation[0].winnerUrl}).`,
    });
  }
  if (facts.audit.duplicateUrls.length > 0) {
    signals.push({
      type: "duplicate_content",
      detail: `Same visible content as ${facts.audit.duplicateUrls.join(", ")}.`,
    });
  }

  // --- MERGE: overlapping intent with a stronger sibling -----------------
  if (cannibalisation.length > 0 || facts.audit.duplicateUrls.length > 0) {
    const mergeTarget =
      cannibalisation[0]?.winnerUrl ?? facts.audit.duplicateUrls[0];
    return finish(
      "MERGE",
      `Merge this page's unique content into ${mergeTarget}. After merging, a 301 is appropriate ONLY if the pages are genuinely relevant replacements; otherwise serve 404/410. Human decision required.`,
    );
  }

  // --- PRUNE: collapsed demand, verified no-conversions, real age --------
  if (
    decay.status === "collapsed" &&
    facts.gsc.available === "verified" &&
    facts.ga4.available === "verified" &&
    facts.ga4.keyEvents === 0 &&
    (facts.ageDays === null || facts.ageDays >= PRUNE_MIN_AGE_DAYS)
  ) {
    return finish(
      "PRUNE",
      `Demand for this page collapsed and GA4 verifies zero conversions. Human decision required: 301 only to a genuinely relevant replacement; otherwise 404/410. Do not delete on this recommendation alone.`,
    );
  }
  // Collapsed demand but GA4 unverified: never prune blind.
  if (decay.status === "collapsed" && facts.ga4.available === "unverified") {
    signals.push({
      type: "insufficient_data",
      detail:
        "GA4 is not connected — conversion impact of pruning is unverified.",
    });
    return finish("INVESTIGATE");
  }
  // Collapsed demand on a young page: too early to call.
  if (
    decay.status === "collapsed" &&
    facts.ageDays !== null &&
    facts.ageDays < PRUNE_MIN_AGE_DAYS
  ) {
    signals.push({
      type: "young_page",
      detail: `Only ${facts.ageDays} days old — collapsed demand may be seasonality.`,
    });
    return finish("INVESTIGATE");
  }

  // --- UPDATE: worth improving ------------------------------------------
  const thin =
    facts.audit.wordCount !== null &&
    facts.audit.wordCount < THIN_CONTENT_WORDS;
  const ranksButBuried =
    facts.gsc.available === "verified" &&
    facts.gsc.current.impressions > 0 &&
    facts.gsc.queries.some(
      (query) =>
        query.position > 0 && query.position <= THIN_CONTENT_MAX_POSITION,
    );
  if (decay.status === "decaying") {
    if (facts.ageDays !== null && facts.ageDays >= STALE_AGE_DAYS) {
      signals.push({
        type: "stale",
        detail: `${facts.ageDays} days since first seen — content may be outdated.`,
      });
    }
    return finish(
      "UPDATE",
      "Refresh the content: update facts, expand the sections that still rank, and re-check the SERP intent.",
    );
  }
  if (thin && ranksButBuried) {
    signals.push({
      type: "thin_content",
      detail: `${facts.audit.wordCount} words while ranking in the top ${THIN_CONTENT_MAX_POSITION} — too thin to hold the rank.`,
    });
    return finish(
      "UPDATE",
      "Expand this page: it ranks but does not answer the query deeply enough to convert or hold position.",
    );
  }

  // --- KEEP --------------------------------------------------------------
  return finish("KEEP");
}
