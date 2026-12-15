import { LifecycleService } from "@/server/features/lifecycle/services/LifecycleService";
import { PortfolioReviewRepository } from "@/server/features/portfolio-review/repositories/PortfolioReviewRepository";
import {
  cadenceGeneratesVerdicts,
  defaultDueAt,
  type PortfolioCadence,
} from "@/shared/portfolio-review";

function errorToMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

type PortfolioReviewRunResult = {
  id: string;
  status: "completed" | "failed";
  payload: Record<string, unknown>;
  /** Message when the run failed; null on success. */
  errorMessage: string | null;
};

/** One portfolio review for one project. Every run persists its FULL payload
 *  — inputs, per-source availability, verdict counts, and any error — into
 *  portfolio_review_runs. Hard guarantees (issue #2 rules):
 *  - nothing here deletes, noindexes, merges, redirects, or auto-approves;
 *  - destructive actions stay human-gated via lifecycle approvals;
 *  - unavailable external data is recorded "unverified", never zero. */
export const PortfolioReviewService = {
  async runForProject(input: {
    projectId: string;
    organizationId: string;
    cadence: PortfolioCadence;
    trigger: "cron" | "telegram" | "manual" | "mcp";
    triggeredBy: string;
  }): Promise<PortfolioReviewRunResult> {
    const run = await PortfolioReviewRepository.startRun({
      projectId: input.projectId,
      organizationId: input.organizationId,
      cadence: input.cadence,
      trigger: input.trigger,
      triggeredBy: input.triggeredBy,
    });
    const startedAt = Date.now();

    const payload: Record<string, unknown> = {
      cadence: input.cadence,
      trigger: input.trigger,
      triggeredBy: input.triggeredBy,
      generatesVerdicts: cadenceGeneratesVerdicts(input.cadence),
      sources: {},
    };
    // The payload survives even a partial failure — every run is auditable.
    let failure: unknown = null;

    try {
      const generateVerdicts = cadenceGeneratesVerdicts(input.cadence);
      // Every run also collects the 365-day GA4 window the monthly audit
      // calls for; it lands in the payload and is marked unverified when GA4
      // can't serve it (disconnected or short retention).
      const lifecycle = await LifecycleService.generate({
        projectId: input.projectId,
        organizationId: input.organizationId,
        runId: run.id,
        collectOnly: !generateVerdicts,
        includeAnnualWindow: true,
      });
      payload.evaluatedUrls = lifecycle.evaluated;
      payload.sources = lifecycle.sources;
      payload.ga4Annual = {
        available: lifecycle.ga4Annual?.available ?? false,
        detail: lifecycle.ga4Annual?.detail ?? null,
        urlCount: lifecycle.ga4Annual?.urlCount ?? 0,
        rows: lifecycle.ga4Annual?.rows ?? [],
      };
      if (generateVerdicts) {
        payload.verdictCounts = lifecycle.verdictCounts;
        payload.insertedRecommendations = lifecycle.insertedRecommendations;
      } else {
        // Monthly data-collection review: classify but write NOTHING — no
        // recommendation rows until the quarterly+ review.
        payload.verdictCounts = lifecycle.verdictCounts;
        payload.insertedRecommendations = 0;
        payload.note =
          "Monthly cadence collects data only (collectOnly); verdicts and recommendations run on quarterly+ reviews.";
      }
    } catch (error) {
      failure = error;
    }

    const durationMs = Date.now() - startedAt;
    payload.durationMs = durationMs;

    const status: "completed" | "failed" = failure ? "failed" : "completed";
    await PortfolioReviewRepository.completeRun({
      id: run.id,
      status,
      payload,
      error: failure,
      durationMs,
    });

    return {
      id: run.id,
      status,
      payload,
      errorMessage: failure === null ? null : errorToMessage(failure),
    };
  },

  /** Ensure the standard recurring schedules exist for a project (monthly +
   *  quarterly + half_yearly + annually), enabled by default. Existing rows
   *  are never overwritten — operators' disabled flags and due dates win. */
  async ensureDefaultSchedules(input: {
    projectId: string;
    organizationId: string;
    nowIso: string;
  }): Promise<void> {
    for (const cadence of [
      "monthly",
      "quarterly",
      "half_yearly",
      "annually",
    ] as const) {
      const existing = await PortfolioReviewRepository.getSchedule(
        input.projectId,
        cadence,
      );
      if (existing) continue;
      await PortfolioReviewRepository.upsertSchedule({
        projectId: input.projectId,
        organizationId: input.organizationId,
        cadence,
        enabled: true,
        dueAt: defaultDueAt(cadence, input.nowIso),
      });
    }
  },

  async listSchedules(projectId: string) {
    return PortfolioReviewRepository.listSchedulesForProject(projectId);
  },

  async listSchedulesForOrganization(organizationId: string) {
    return PortfolioReviewRepository.listSchedulesForOrganization(
      organizationId,
    );
  },

  async setSchedule(input: {
    projectId: string;
    organizationId: string;
    cadence: "monthly" | "quarterly" | "half_yearly" | "annually";
    enabled: boolean;
    dueAt?: string;
  }) {
    return PortfolioReviewRepository.upsertSchedule({
      projectId: input.projectId,
      organizationId: input.organizationId,
      cadence: input.cadence,
      enabled: input.enabled,
      dueAt: input.dueAt ?? null,
    });
  },

  async listRuns(input: { projectId: string; limit: number }) {
    return PortfolioReviewRepository.listRuns(input.projectId, input.limit);
  },

  async getRun(input: { projectId: string; runId: string }) {
    return PortfolioReviewRepository.getRun(input.projectId, input.runId);
  },
};
