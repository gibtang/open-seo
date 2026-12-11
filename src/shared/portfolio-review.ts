// Recurring portfolio review cadences (issue #2). The weekly cadence is a
// PUBLISHING quota (human work), not a data review, so the automated schedule
// covers monthly, quarterly, half-yearly, and annually.

export const PORTFOLIO_CADENCES = [
  "monthly",
  "quarterly",
  "half_yearly",
  "annually",
  "manual",
] as const;

export type PortfolioCadence = (typeof PORTFOLIO_CADENCES)[number];

/** Cadences that run on the cron schedule (everything but one-off manual). */
export const SCHEDULED_CADENCES = [
  "monthly",
  "quarterly",
  "half_yearly",
  "annually",
] as const;
export type ScheduledCadence = Exclude<PortfolioCadence, "manual">;

/** Cadence length in days, for computing the next due date. Half-yearly is
 *  182.5 days — rounded to 183 so the drift stays in the operator's favor. */
const CADENCE_DAYS: Record<ScheduledCadence, number> = {
  monthly: 30,
  quarterly: 91,
  half_yearly: 183,
  annually: 365,
};

/** The review depth each cadence runs. Quarterly and above generate lifecycle
 *  verdicts; monthly is a data-collection review (inventory + metrics). */
export function cadenceGeneratesVerdicts(cadence: PortfolioCadence): boolean {
  return (
    cadence === "quarterly" ||
    cadence === "half_yearly" ||
    cadence === "annually" ||
    cadence === "manual"
  );
}

/** Advance a due date by one cadence, from the given moment (ISO timestamps,
 *  UTC). Injectable `now` keeps scheduling math testable. */
export function nextDueAt(cadence: ScheduledCadence, fromIso: string): string {
  const from = new Date(fromIso);
  if (Number.isNaN(from.getTime())) {
    throw new Error(`Invalid due date: ${fromIso}`);
  }
  const next = new Date(from.getTime() + CADENCE_DAYS[cadence] * 86_400_000);
  return next.toISOString();
}

/** Default due dates for freshly-created schedules: first monthly run in 7
 *  days, first quarterly in 30, half-yearly in 90, annually in 180 — staggered
 *  so a newly onboarded portfolio doesn't run everything at once. */
export function defaultDueAt(
  cadence: ScheduledCadence,
  nowIso: string,
): string {
  const offsetDays: Record<ScheduledCadence, number> = {
    monthly: 7,
    quarterly: 30,
    half_yearly: 90,
    annually: 180,
  };
  return new Date(
    new Date(nowIso).getTime() + offsetDays[cadence] * 86_400_000,
  ).toISOString();
}
