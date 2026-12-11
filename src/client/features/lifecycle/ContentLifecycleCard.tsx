import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import * as React from "react";
import { toast } from "sonner";
import { getStandardErrorMessage } from "@/client/lib/error-messages";
import {
  getInventory,
  setInventoryMeta,
} from "@/serverFunctions/inventory";
import {
  decideLifecycleRecommendation,
  getLifecycleRecommendations,
  runLifecycleReview,
} from "@/serverFunctions/lifecycle";

/** Compact URL inventory view: crawl status, publish/lastmod dates with their
 *  source, and manual topic/intent editing (survives every audit sync). */
function InventorySection({ projectId }: { projectId: string }) {
  const queryClient = useQueryClient();
  const inventoryQuery = useQuery({
    queryKey: ["urlInventory", projectId],
    queryFn: () => getInventory({ data: { projectId, page: 1, pageSize: 10 } }),
  });
  const [drafts, setDrafts] = React.useState<
    Record<string, { topic: string; intent: string }>
  >({});

  const saveMutation = useMutation({
    mutationFn: (input: {
      url: string;
      topic: string | null;
      intent: string | null;
    }) => setInventoryMeta({ data: { projectId, ...input } }),
    onSuccess: () => {
      toast.success("Inventory metadata saved");
      void queryClient.invalidateQueries({
        queryKey: ["urlInventory", projectId],
      });
    },
    onError: (error) => toast.error(getStandardErrorMessage(error)),
  });

  if (inventoryQuery.isLoading) {
    return (
      <p className="text-sm text-base-content/55">Loading URL inventory…</p>
    );
  }
  if (inventoryQuery.isError) {
    return (
      <p className="text-sm text-base-content/55">
        URL inventory unavailable (no completed site audit yet).
      </p>
    );
  }
  const inventoryData = inventoryQuery.data;
  if (!inventoryData) {
    return (
      <p className="text-sm text-base-content/55">
        URL inventory unavailable (no completed site audit yet).
      </p>
    );
  }
  const { rows, total } = inventoryData;
  if (total === 0) {
    return (
      <p className="text-sm text-base-content/55">
        URL inventory is empty — run a site audit first.
      </p>
    );
  }

  return (
    <div className="space-y-3">
      <p className="text-xs text-base-content/55">
        {total} URL{total === 1 ? "" : "s"} in the inventory
        {rows.length < total ? ` (showing ${rows.length})` : ""}. Publish dates
        come from page JSON-LD, sitemap lastmod, or manual entry; missing dates
        read “unverified”, never zero.
      </p>
      <ul className="space-y-2">
        {rows.map((row) => {
          const draft = drafts[row.url] ?? {
            topic: row.topic ?? "",
            intent: row.intent ?? "",
          };
          return (
            <li
              key={row.url}
              className="rounded-lg border border-base-300 p-3 text-sm"
            >
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <a
                  href={row.url}
                  target="_blank"
                  rel="noreferrer"
                  className="truncate font-mono text-xs hover:underline"
                >
                  {row.url}
                </a>
                <span className="text-xs text-base-content/55">
                  {row.statusCode ?? "—"}
                  {row.isIndexable === false ? " · noindex" : ""}
                </span>
                <span className="text-xs text-base-content/55">
                  published: {row.publishedAt ?? "unverified"} (
                  {row.publishDateSource})
                </span>
                {row.lastModifiedAt ? (
                  <span className="text-xs text-base-content/55">
                    modified: {row.lastModifiedAt}
                  </span>
                ) : null}
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  className="input input-bordered input-xs w-40"
                  placeholder="Topic"
                  value={draft.topic}
                  onChange={(event) =>
                    setDrafts((current) => ({
                      ...current,
                      [row.url]: { ...draft, topic: event.target.value },
                    }))
                  }
                />
                <input
                  type="text"
                  className="input input-bordered input-xs w-40"
                  placeholder="Intent"
                  value={draft.intent}
                  onChange={(event) =>
                    setDrafts((current) => ({
                      ...current,
                      [row.url]: { ...draft, intent: event.target.value },
                    }))
                  }
                />
                <button
                  type="button"
                  className="btn btn-ghost btn-xs"
                  disabled={
                    saveMutation.isPending ||
                    (draft.topic === (row.topic ?? "") &&
                      draft.intent === (row.intent ?? ""))
                  }
                  onClick={() =>
                    saveMutation.mutate({
                      url: row.url,
                      topic: draft.topic.trim() || null,
                      intent: draft.intent.trim() || null,
                    })
                  }
                >
                  Save
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** Content-lifecycle panel (issues #1/#2): per-URL verdicts with an explicit
 *  human-approval state. Approve/reject record sign-off ONLY — deleting,
 *  noindexing, merging, and redirecting stay manual, outside this app. */
export function ContentLifecycleCard({ projectId }: { projectId: string }) {
  const queryClient = useQueryClient();
  const [running, setRunning] = React.useState(false);
  const [lastSummary, setLastSummary] = React.useState<string | null>(null);

  const recommendationsQuery = useQuery({
    queryKey: ["lifecycleRecommendations", projectId],
    queryFn: () => getLifecycleRecommendations({ data: { projectId } }),
  });

  const runMutation = useMutation({
    mutationFn: () => runLifecycleReview({ data: { projectId } }),
    onSuccess: (result) => {
      setRunning(false);
      const counts = Object.entries(result.verdictCounts)
        .map(([verdict, count]) => `${verdict}: ${count}`)
        .join(", ");
      setLastSummary(
        `${result.evaluated} URLs evaluated (${counts || "no verdicts"}); ${result.insertedRecommendations} new recommendation(s). Sources — crawl: ${result.sources.crawl.available ? "verified" : "unverified"}, GSC: ${result.sources.gsc.available ? "verified" : "unverified"}, GA4: ${result.sources.ga4.available ? "verified" : "unverified"}.`,
      );
      void queryClient.invalidateQueries({
        queryKey: ["lifecycleRecommendations", projectId],
      });
    },
    onError: (error) => {
      setRunning(false);
      toast.error(getStandardErrorMessage(error));
    },
  });

  const decideMutation = useMutation({
    mutationFn: (input: {
      recommendationId: string;
      decision: "approved" | "rejected" | "dismissed";
    }) => decideLifecycleRecommendation({ data: { projectId, ...input } }),
    onSuccess: (result) => {
      toast.success(`Recommendation ${result.status.replace("_", " ")}`);
      void queryClient.invalidateQueries({
        queryKey: ["lifecycleRecommendations", projectId],
      });
    },
    onError: (error) => toast.error(getStandardErrorMessage(error)),
  });

  const recommendations = recommendationsQuery.data?.recommendations ?? [];
  const counts = recommendationsQuery.data?.counts;
  const pending = recommendations.filter(
    (row) => row.status === "pending_approval",
  );

  return (
    <section id="content-lifecycle" className="space-y-3 scroll-mt-6">
      <h2 className="text-sm font-medium text-base-content/50">
        Content lifecycle
      </h2>
      <div className="overflow-hidden rounded-xl border border-base-300 bg-base-100 shadow-sm">
        <div className="space-y-4 p-5 sm:p-6">
          <p className="text-sm text-base-content/70">
            Per-URL KEEP / UPDATE / MERGE / PRUNE / INVESTIGATE verdicts from
            crawl, Search Console, and Analytics data. Destructive
            recommendations require explicit human approval here — approving
            records your sign-off; this app never deletes, noindexes, merges,
            or redirects anything.
          </p>

          <InventorySection projectId={projectId} />

          {counts ? (
            <p className="text-xs text-base-content/55">
              Pending approval: {counts.pending_approval} · Approved:{" "}
              {counts.approved} · Rejected: {counts.rejected} · Dismissed:{" "}
              {counts.dismissed}
            </p>
          ) : null}

          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={running || recommendationsQuery.isLoading}
            onClick={() => {
              setRunning(true);
              runMutation.mutate();
            }}
          >
            {running ? "Running review…" : "Run lifecycle review"}
          </button>

          {lastSummary ? (
            <p className="rounded-lg bg-base-200/60 p-3 text-xs text-base-content/70">
              {lastSummary}
            </p>
          ) : null}

          {recommendationsQuery.isLoading ? (
            <div className="flex items-center gap-2 text-sm text-base-content/50">
              <span className="loading loading-spinner loading-sm" />
              Loading…
            </div>
          ) : pending.length === 0 ? (
            <p className="text-sm text-base-content/55">
              No pending recommendations. Run a review to evaluate the current
              inventory.
            </p>
          ) : (
            <ul className="space-y-3">
              {pending.map((row) => (
                <li
                  key={row.id}
                  className="rounded-lg border border-base-300 p-3.5"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={[
                        "rounded-full px-2 py-0.5 text-xs font-semibold",
                        row.verdict === "PRUNE"
                          ? "bg-error/10 text-error"
                          : row.verdict === "MERGE"
                            ? "bg-warning/10 text-warning"
                            : "bg-info/10 text-info",
                      ].join(" ")}
                    >
                      {row.verdict}
                    </span>
                    <a
                      href={row.url}
                      target="_blank"
                      rel="noreferrer"
                      className="truncate font-mono text-sm hover:underline"
                    >
                      {row.url}
                    </a>
                  </div>
                  {row.proposedAction ? (
                    <p className="mt-1.5 text-xs text-base-content/70">
                      {row.proposedAction}
                    </p>
                  ) : null}
                  <div className="mt-2 flex flex-wrap items-center gap-1">
                    <button
                      type="button"
                      className="btn btn-success btn-xs"
                      disabled={decideMutation.isPending}
                      onClick={() =>
                        decideMutation.mutate({
                          recommendationId: row.id,
                          decision: "approved",
                        })
                      }
                    >
                      Approve
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-xs text-error hover:bg-error/10"
                      disabled={decideMutation.isPending}
                      onClick={() =>
                        decideMutation.mutate({
                          recommendationId: row.id,
                          decision: "rejected",
                        })
                      }
                    >
                      Reject
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-xs"
                      disabled={decideMutation.isPending}
                      onClick={() =>
                        decideMutation.mutate({
                          recommendationId: row.id,
                          decision: "dismissed",
                        })
                      }
                    >
                      Dismiss
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </section>
  );
}
