import { PortfolioReviewRepository } from "@/server/features/portfolio-review/repositories/PortfolioReviewRepository";
import { PortfolioReviewService } from "@/server/features/portfolio-review/services/PortfolioReviewService";
import {
  defaultDueAt,
  nextDueAt,
  SCHEDULED_CADENCES,
  type ScheduledCadence,
} from "@/shared/portfolio-review";

// Cron body for the `scheduled` Worker handler's portfolio leg (server.ts):
// 1. arm any project that has no schedules yet (self-healing — the recurring
//    portfolio review is active for every non-archived project by default),
// 2. claim every due schedule and advance its dueAt BEFORE running
//    (pre-retry-storm semantics, same as scheduled rank checks),
// 3. run the review; failures are logged into portfolio_review_runs with the
//    full error payload and the schedule still advances, so a poison project
//    cannot loop the cron.
export async function runScheduledPortfolioReviews(): Promise<void> {
  const nowIso = new Date().toISOString();

  try {
    await armMissingSchedules(nowIso);
  } catch (error) {
    console.error("[cron] Failed to arm portfolio review schedules:", error);
  }

  const due = await PortfolioReviewRepository.dueSchedules(nowIso);

  for (const schedule of due) {
    try {
      const cadence = schedule.cadence as ScheduledCadence;
      await PortfolioReviewRepository.advanceSchedule({
        id: schedule.id,
        projectId: schedule.projectId,
        cadence,
        nextDueAt: nextDueAt(cadence, nowIso),
        lastRunAt: nowIso,
      });

      const result = await PortfolioReviewService.runForProject({
        projectId: schedule.projectId,
        organizationId: schedule.organizationId,
        cadence,
        trigger: "cron",
        triggeredBy: "system",
      });

      if (result.status === "failed") {
        console.error(
          `[cron] Portfolio review ${result.id} failed for project ${schedule.projectId} (${schedule.projectDomain ?? "no domain"}): ${result.errorMessage}`,
        );
      } else {
        console.log(
          `[cron] Portfolio review ${result.id} completed for project ${schedule.projectId} (${schedule.projectDomain ?? "no domain"})`,
        );
      }
    } catch (error) {
      console.error(
        `[cron] Error processing portfolio review schedule ${schedule.id} (${schedule.projectId}):`,
        error,
      );
    }
  }
}

/** Create the standard schedules (monthly/quarterly/half-yearly/annually,
 *  staggered first-run dates) for every active project missing them. */
async function armMissingSchedules(nowIso: string): Promise<void> {
  const missing = await PortfolioReviewRepository.projectsMissingSchedules();
  for (const project of missing) {
    for (const cadence of SCHEDULED_CADENCES) {
      await PortfolioReviewRepository.upsertSchedule({
        projectId: project.id,
        organizationId: project.organizationId,
        cadence,
        enabled: true,
        dueAt: defaultDueAt(cadence, nowIso),
      });
    }
    if (missing.length > 0) {
      console.log(
        `[cron] Armed portfolio review schedules for project ${project.id}`,
      );
    }
  }
}
