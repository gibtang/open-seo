// Content-lifecycle vocabulary shared by the verdict engine, recommendations,
// UI, and MCP tools (issues #1/#2). Verdicts classify a URL's place in the
// portfolio lifecycle; destructive verdicts block on explicit human approval
// and NO code path in this app executes them.

export const LIFECYCLE_VERDICTS = [
  "KEEP",
  "UPDATE",
  "MERGE",
  "PRUNE",
  "INVESTIGATE",
] as const;
export type LifecycleVerdict = (typeof LIFECYCLE_VERDICTS)[number];

export const LIFECYCLE_DESTRUCTIVE_ACTIONS = [
  "none",
  "delete",
  "noindex",
  "merge",
  "redirect",
] as const;
export type LifecycleDestructiveAction =
  (typeof LIFECYCLE_DESTRUCTIVE_ACTIONS)[number];

export const LIFECYCLE_RECOMMENDATION_STATUSES = [
  "pending_approval",
  "approved",
  "rejected",
  "dismissed",
] as const;
export type LifecycleRecommendationStatus =
  (typeof LIFECYCLE_RECOMMENDATION_STATUSES)[number];

/** Per-source data availability. "unverified" means the source was missing or
 *  unreachable — its absence is recorded, never treated as zero (portfolio
 *  rule: unavailable external data stays unverified). */
export const LIFECYCLE_DATA_AVAILABILITY = ["verified", "unverified"] as const;
export type LifecycleDataAvailability =
  (typeof LIFECYCLE_DATA_AVAILABILITY)[number];

/** Which recommendations need a human decision before anything destructive
 *  may happen manually. PRUNE and MERGE always; others never. */
export function requiresHumanApproval(verdict: LifecycleVerdict): boolean {
  return verdict === "PRUNE" || verdict === "MERGE";
}

export function destructiveActionFor(
  verdict: LifecycleVerdict,
): LifecycleDestructiveAction {
  switch (verdict) {
    case "PRUNE":
      return "delete";
    case "MERGE":
      return "merge";
    default:
      return "none";
  }
}
