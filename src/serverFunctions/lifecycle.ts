import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { LifecycleService } from "@/server/features/lifecycle/services/LifecycleService";
import { LifecycleRecommendationRepository } from "@/server/features/lifecycle/repositories/LifecycleRecommendationRepository";
import { requireProjectContext } from "@/serverFunctions/middleware";

const projectScopedSchema = z.object({ projectId: z.string().min(1) });

const listSchema = projectScopedSchema.extend({
  status: z
    .enum(["pending_approval", "approved", "rejected", "dismissed"])
    .optional(),
});

const decideSchema = projectScopedSchema.extend({
  recommendationId: z.string().min(1),
  decision: z.enum(["approved", "rejected", "dismissed"]),
  note: z.string().max(2000).nullish(),
});

/** Lifecycle recommendations with counts. Read-only — approval happens in its
 *  own call so a human consciously signs off. */
export const getLifecycleRecommendations = createServerFn({
  method: "POST",
})
  .middleware(requireProjectContext)
  .validator(listSchema)
  .handler(async ({ data, context }) => {
    const [recommendations, counts] = await Promise.all([
      LifecycleService.listRecommendations({
        projectId: context.projectId,
        status: data.status,
      }),
      LifecycleService.countsByStatus(context.projectId),
    ]);
    return { recommendations, counts };
  });

/** Run the verdict engine now (also runs on the portfolio review schedule).
 *  Produces verdicts + open recommendations; never executes anything. */
export const runLifecycleReview = createServerFn({ method: "POST" })
  .middleware(requireProjectContext)
  .validator(projectScopedSchema)
  .handler(async ({ context }) => {
    return LifecycleService.generate({
      projectId: context.projectId,
      organizationId: context.organizationId,
      runId: null,
    });
  });

/** Record a human decision on a recommendation. Approval is a sign-off only:
 *  deletion, noindexing, merging, and redirecting remain manual operations
 *  outside this app. Only pending recommendations can transition. */
export const decideLifecycleRecommendation = createServerFn({
  method: "POST",
})
  .middleware(requireProjectContext)
  .validator(decideSchema)
  .handler(async ({ data, context }) => {
    const row = await LifecycleRecommendationRepository.decide({
      id: data.recommendationId,
      projectId: context.projectId,
      userId: context.userId,
      decision: data.decision,
      note: data.note ?? null,
    });
    if (!row) {
      throw new Error(
        "Recommendation not found or already decided (only pending recommendations can transition).",
      );
    }
    return { updated: true, status: row.status };
  });
