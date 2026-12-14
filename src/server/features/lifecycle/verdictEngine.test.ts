import { describe, expect, it } from "vitest";
import {
  classifyDecay,
  classifyUrl,
  detectCannibalisation,
  type LifecycleUrlFacts,
} from "@/server/features/lifecycle/verdictEngine";

function facts(overrides: Partial<LifecycleUrlFacts> = {}): LifecycleUrlFacts {
  return {
    url: "https://example.com/page",
    ageDays: 400,
    audit: {
      available: "verified",
      statusCode: 200,
      fetchClass: "ok",
      isIndexable: true,
      canonicalUrl: null,
      wordCount: 900,
      internalLinkCount: 5,
      contentHash: null,
      duplicateUrls: [],
    },
    gsc: {
      available: "verified",
      current: { clicks: 100, impressions: 2_000 },
      previous: { clicks: 100, impressions: 2_000 },
      queries: [],
      cannibalisation: [],
    },
    ga4: {
      available: "verified",
      sessions: 50,
      engagedSessions: 30,
      keyEvents: 1,
    },
    ...overrides,
  };
}

describe("classifyDecay", () => {
  it("reports insufficient without a previous window", () => {
    expect(classifyDecay({ clicks: 0, impressions: 0 }, null)).toEqual({
      status: "insufficient",
      ratio: null,
    });
  });

  it("flags collapsed demand only on a real click base", () => {
    expect(
      classifyDecay(
        { clicks: 5, impressions: 100 },
        { clicks: 40, impressions: 1_000 },
      ).status,
    ).toBe("collapsed");
    // 2 -> 0 is a smaller absolute drop but a real ratio on a ≥30 base.
    expect(
      classifyDecay(
        { clicks: 2, impressions: 100 },
        { clicks: 40, impressions: 1_000 },
      ).status,
    ).toBe("collapsed");
    // Small previous base can never "collapse".
    expect(
      classifyDecay(
        { clicks: 0, impressions: 10 },
        { clicks: 20, impressions: 500 },
      ).status,
    ).toBe("decaying");
  });

  it("treats flat and growing demand as stable/growing", () => {
    expect(
      classifyDecay(
        { clicks: 100, impressions: 2_000 },
        { clicks: 100, impressions: 2_000 },
      ).status,
    ).toBe("stable");
    expect(
      classifyDecay(
        { clicks: 150, impressions: 2_000 },
        { clicks: 100, impressions: 2_000 },
      ).status,
    ).toBe("growing");
  });
});

describe("detectCannibalisation", () => {
  it("marks the outranked page per overlapping query", () => {
    const overlaps = detectCannibalisation([
      {
        query: "best ramen tokyo",
        page: "https://example.com/guide-a",
        clicks: 80,
        impressions: 900,
        position: 3,
      },
      {
        query: "best ramen tokyo",
        page: "https://example.com/guide-b",
        clicks: 10,
        impressions: 700,
        position: 9,
      },
    ]);
    expect(overlaps.get("https://example.com/guide-b")).toEqual([
      {
        query: "best ramen tokyo",
        winnerUrl: "https://example.com/guide-a",
        winnerClicks: 80,
        myClicks: 10,
      },
    ]);
    expect(overlaps.has("https://example.com/guide-a")).toBe(false);
  });

  it("ignores queries with a single qualifying page", () => {
    const overlaps = detectCannibalisation([
      {
        query: "solo",
        page: "https://example.com/a",
        clicks: 5,
        impressions: 900,
        position: 2,
      },
    ]);
    expect(overlaps.size).toBe(0);
  });
});

describe("classifyUrl", () => {
  it("KEEP for healthy pages", () => {
    expect(classifyUrl(facts()).verdict).toBe("KEEP");
  });

  it("INVESTIGATE on crawl errors, never lifecycle guesses", () => {
    expect(
      classifyUrl(facts({ audit: { ...facts().audit, statusCode: 404 } }))
        .verdict,
    ).toBe("INVESTIGATE");
    expect(
      classifyUrl(facts({ audit: { ...facts().audit, fetchClass: "blocked" } }))
        .verdict,
    ).toBe("INVESTIGATE");
    expect(
      classifyUrl(facts({ audit: { ...facts().audit, isIndexable: false } }))
        .verdict,
    ).toBe("INVESTIGATE");
  });

  it("MERGE on cannibalisation and requires human approval", () => {
    const result = classifyUrl(
      facts({
        gsc: {
          ...facts().gsc,
          cannibalisation: [
            {
              query: "best ramen tokyo",
              winnerUrl: "https://example.com/guide-a",
              winnerClicks: 80,
              myClicks: 10,
            },
          ],
        },
      }),
    );
    expect(result.verdict).toBe("MERGE");
    expect(result.requiresApproval).toBe(true);
    expect(result.destructiveAction).toBe("merge");
    expect(result.proposedAction).toContain("guide-a");
  });

  it("PRUNE only for verified collapsed demand with verified zero conversions", () => {
    const result = classifyUrl(
      facts({
        gsc: {
          ...facts().gsc,
          current: { clicks: 2, impressions: 300 },
          previous: { clicks: 50, impressions: 4_000 },
        },
        ga4: {
          available: "verified",
          sessions: 1,
          engagedSessions: 0,
          keyEvents: 0,
        },
      }),
    );
    expect(result.verdict).toBe("PRUNE");
    expect(result.requiresApproval).toBe(true);
    expect(result.proposedAction).toContain("404/410");
  });

  it("never prunes from zero traffic or age alone", () => {
    // Zero-from-zero: no demand ever existed — not decay.
    const zero = classifyUrl(
      facts({
        gsc: {
          ...facts().gsc,
          current: { clicks: 0, impressions: 5 },
          previous: { clicks: 0, impressions: 5 },
        },
        ga4: {
          available: "verified",
          sessions: 0,
          engagedSessions: 0,
          keyEvents: 0,
        },
      }),
    );
    expect(zero.verdict).not.toBe("PRUNE");

    // Collapsed demand but unverified GA4 → INVESTIGATE, never PRUNE.
    const unverified = classifyUrl(
      facts({
        gsc: {
          ...facts().gsc,
          current: { clicks: 2, impressions: 300 },
          previous: { clicks: 50, impressions: 4_000 },
        },
        ga4: {
          available: "unverified",
          sessions: 0,
          engagedSessions: 0,
          keyEvents: 0,
        },
      }),
    );
    expect(unverified.verdict).toBe("INVESTIGATE");

    // Collapsed demand on a young page → INVESTIGATE.
    const young = classifyUrl(
      facts({
        ageDays: 30,
        gsc: {
          ...facts().gsc,
          current: { clicks: 2, impressions: 300 },
          previous: { clicks: 50, impressions: 4_000 },
        },
        ga4: {
          available: "verified",
          sessions: 1,
          engagedSessions: 0,
          keyEvents: 0,
        },
      }),
    );
    expect(young.verdict).toBe("INVESTIGATE");

    // Zero traffic, ancient page, but conversions exist → KEEP.
    const converting = classifyUrl(
      facts({
        gsc: {
          ...facts().gsc,
          current: { clicks: 0, impressions: 10 },
          previous: { clicks: 0, impressions: 10 },
        },
        ga4: {
          available: "verified",
          sessions: 3,
          engagedSessions: 2,
          keyEvents: 2,
        },
      }),
    );
    expect(converting.verdict).toBe("KEEP");
  });

  it("UPDATE for moderate decay and for thin ranking pages", () => {
    const decaying = classifyUrl(
      facts({
        gsc: {
          ...facts().gsc,
          current: { clicks: 12, impressions: 900 },
          previous: { clicks: 40, impressions: 2_000 },
        },
      }),
    );
    expect(decaying.verdict).toBe("UPDATE");

    const thin = classifyUrl(
      facts({
        audit: { ...facts().audit, wordCount: 120 },
        gsc: {
          ...facts().gsc,
          current: { clicks: 30, impressions: 3_000 },
          previous: { clicks: 28, impressions: 2_900 },
          queries: [
            { query: "ramen guide", clicks: 10, impressions: 800, position: 7 },
          ],
        },
      }),
    );
    expect(thin.verdict).toBe("UPDATE");
    expect(thin.signals.some((signal) => signal.type === "thin_content")).toBe(
      true,
    );
  });

  it("INVESTIGATE when nothing is verified", () => {
    const result = classifyUrl(
      facts({
        audit: { ...facts().audit, available: "unverified" },
      }),
    );
    expect(result.verdict).toBe("INVESTIGATE");
    expect(result.dataAvailability.crawl).toBe("unverified");
  });
});
