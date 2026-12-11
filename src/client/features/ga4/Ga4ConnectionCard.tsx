import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { isHostedClientAuthMode } from "@/lib/auth-mode";
import { getStandardErrorMessage } from "@/client/lib/error-messages";
import { captureClientEvent } from "@/client/lib/posthog";
import { GoogleGlyph } from "@/client/features/gsc/GoogleGlyph";
import { startGa4Link } from "@/client/features/ga4/startGa4Link";
import {
  disconnectGa4,
  getGa4Connection,
  listGa4Properties,
  setGa4Property,
} from "@/serverFunctions/ga4";

const GRANT_STATUS_KEY = ["ga4GrantStatus"];

/** Google Analytics 4 connection card: pick the property whose Data API
 *  reporting backs this project's per-URL engagement/conversion metrics.
 *  Mirrors the Search Console connection card's states (checking / setup
 *  required / picker / connected). */
export function Ga4ConnectionCard({ projectId }: { projectId: string }) {
  const hosted = isHostedClientAuthMode();
  const queryClient = useQueryClient();
  const [picking, setPicking] = React.useState(false);
  const [selection, setSelection] = React.useState<{
    accountId: string;
    propertyId: string;
    propertyName?: string;
  } | null>(null);

  const connectionKey = ["ga4Connection", projectId];
  const connectionQuery = useQuery({
    queryKey: connectionKey,
    queryFn: () => getGa4Connection({ data: { projectId } }),
  });
  const connection = connectionQuery.data;
  const connected = Boolean(connection?.connected);
  const selfHostedNeedsSetup =
    !hosted && connectionQuery.isSuccess && !connection?.googleOAuthConfigured;

  const showPicker = picking || (connection?.currentUserHasGrant && !connected);
  const propertiesQuery = useQuery({
    queryKey: ["ga4Properties", projectId],
    queryFn: () => listGa4Properties({ data: { projectId } }),
    enabled: Boolean(showPicker && !selfHostedNeedsSetup),
  });
  const accounts = React.useMemo(
    () => propertiesQuery.data?.accounts ?? [],
    [propertiesQuery.data?.accounts],
  );

  React.useEffect(() => {
    if (selection) return;
    for (const account of accounts) {
      const selected = account.properties.find(
        (property) => property.isSelected,
      );
      if (selected) {
        setSelection({
          accountId: account.accountId,
          propertyId: selected.propertyId,
          propertyName: selected.displayName,
        });
        return;
      }
    }
  }, [accounts, selection]);

  const setPropertyMutation = useMutation({
    mutationFn: (selected: NonNullable<typeof selection>) =>
      setGa4Property({ data: { projectId, ...selected } }),
    onSuccess: () => {
      captureClientEvent("ga4:property_select");
      toast.success("Google Analytics connected");
      setPicking(false);
      void queryClient.invalidateQueries({ queryKey: connectionKey });
      void queryClient.invalidateQueries({ queryKey: GRANT_STATUS_KEY });
    },
    onError: (error) => toast.error(getStandardErrorMessage(error)),
  });

  const disconnectMutation = useMutation({
    mutationFn: () => disconnectGa4({ data: { projectId } }),
    onSuccess: () => {
      toast.success("Google Analytics disconnected");
      setPicking(false);
      setSelection(null);
      void queryClient.invalidateQueries({ queryKey: connectionKey });
      void queryClient.invalidateQueries({ queryKey: GRANT_STATUS_KEY });
    },
    onError: (error) => toast.error(getStandardErrorMessage(error)),
  });

  const handleConnect = () => void startGa4Link(window.location.href);

  const status: "connected" | "disconnected" | "setup_required" | undefined =
    connectionQuery.isLoading
      ? undefined
      : selfHostedNeedsSetup
        ? "setup_required"
        : connected
          ? "connected"
          : "disconnected";

  return (
    <div className="overflow-hidden rounded-xl border border-base-300 bg-base-100 shadow-sm">
      <div className="flex items-start justify-between gap-4 p-5 sm:p-6">
        <h2 className="text-base font-semibold leading-tight">
          Google Analytics 4
        </h2>
        {status ? <StatusPill status={status} /> : null}
      </div>
      <div className="border-t border-base-300 p-5 sm:p-6">
        {connectionQuery.isLoading ? (
          <div className="flex items-center gap-2 text-sm text-base-content/50">
            <span className="loading loading-spinner loading-sm" />
            Checking…
          </div>
        ) : selfHostedNeedsSetup ? (
          <p className="text-sm text-warning">
            Self-hosted Google Analytics needs GOOGLE_CLIENT_ID,
            GOOGLE_CLIENT_SECRET, and BETTER_AUTH_SECRET. See the self-hosting
            docs for the extra OAuth redirect URI to register.
          </p>
        ) : connected && !picking ? (
          <div className="space-y-4">
            <div className="flex items-center gap-3 rounded-lg border border-base-300 bg-base-200/40 p-3.5">
              <div className="grid size-9 shrink-0 place-items-center rounded-md border border-base-300 bg-base-100">
                <GoogleGlyph className="size-[18px]" />
              </div>
              <div className="min-w-0">
                <p className="truncate font-mono text-sm">
                  {connection?.propertyName
                    ? `${connection.propertyName} (${connection.propertyId})`
                    : (connection?.propertyId ?? "")}
                </p>
                {connection?.connectedByEmail ? (
                  <p className="truncate text-xs text-base-content/55">
                    Connected by {connection.connectedByEmail}
                  </p>
                ) : null}
              </div>
            </div>
            <div className="flex items-center gap-1">
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => {
                  setSelection(null);
                  setPicking(true);
                }}
              >
                Change property
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm text-error hover:bg-error/10"
                onClick={() => disconnectMutation.mutate()}
                disabled={disconnectMutation.isPending}
              >
                Disconnect
              </button>
            </div>
          </div>
        ) : showPicker ? (
          <div className="space-y-4">
            {propertiesQuery.isLoading ? (
              <div className="flex items-center gap-2 text-sm text-base-content/50">
                <span className="loading loading-spinner loading-sm" />
                Loading properties…
              </div>
            ) : propertiesQuery.isError ? (
              <div className="space-y-2">
                <p className="text-sm text-error">
                  Could not load Google Analytics properties.
                </p>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => void propertiesQuery.refetch()}
                >
                  Retry
                </button>
              </div>
            ) : accounts.some((account) => account.requiresReconnect) ? (
              <div className="space-y-2">
                <p className="text-sm text-warning">
                  The Google Analytics connection expired or was revoked.
                </p>
                <button
                  type="button"
                  onClick={handleConnect}
                  className="inline-flex items-center gap-2.5 rounded-lg border border-base-300 bg-base-100 px-4 py-2.5 text-sm font-semibold text-base-content shadow-sm transition hover:bg-base-200 hover:shadow focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                >
                  <GoogleGlyph className="size-[18px]" />
                  Reconnect Google
                </button>
              </div>
            ) : (
              <div className="space-y-3">
                <p className="text-sm text-base-content/70">
                  Pick the GA4 property for this site. Analytics supplies
                  per-URL sessions, engagement, and conversions alongside Search
                  Console.
                </p>
                <div className="max-h-64 space-y-1 overflow-y-auto">
                  {accounts.flatMap((account) =>
                    account.properties.map((property) => (
                      <label
                        key={`${account.accountId}:${property.propertyId}`}
                        className="flex cursor-pointer items-center gap-3 rounded-lg border border-base-300 bg-base-100 px-3 py-2 text-sm hover:bg-base-200/60"
                      >
                        <input
                          type="radio"
                          name="ga4-property"
                          className="radio radio-primary radio-xs"
                          checked={
                            selection?.accountId === account.accountId &&
                            selection?.propertyId === property.propertyId
                          }
                          onChange={() =>
                            setSelection({
                              accountId: account.accountId,
                              propertyId: property.propertyId,
                              propertyName: property.displayName,
                            })
                          }
                        />
                        <span className="min-w-0 truncate">
                          {property.displayName}
                          {property.accountName ? (
                            <span className="text-base-content/50">
                              {" "}
                              · {property.accountName}
                            </span>
                          ) : null}
                          <span className="ml-2 font-mono text-xs text-base-content/50">
                            {property.propertyId}
                          </span>
                        </span>
                      </label>
                    )),
                  )}
                </div>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={!selection || setPropertyMutation.isPending}
                    onClick={() =>
                      selection && setPropertyMutation.mutate(selection)
                    }
                  >
                    {setPropertyMutation.isPending ? "Connecting…" : "Connect"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => {
                      setPicking(false);
                      setSelection(null);
                    }}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </div>
        ) : (
          <div className="space-y-4">
            <p className="text-sm text-base-content/70">
              Connect Google Analytics to see sessions, engagement, and
              conversions per URL — the Search Console data alone can't show
              whether a page actually converts.
            </p>
            <button
              type="button"
              onClick={handleConnect}
              className="inline-flex items-center gap-2.5 rounded-lg border border-base-300 bg-base-100 px-4 py-2.5 text-sm font-semibold text-base-content shadow-sm transition hover:bg-base-200 hover:shadow focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
            >
              <GoogleGlyph className="size-[18px]" />
              Connect with Google
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function StatusPill({
  status,
}: {
  status: "connected" | "disconnected" | "setup_required";
}) {
  const connected = status === "connected";
  const setupRequired = status === "setup_required";
  return (
    <span
      className={[
        "inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium",
        connected
          ? "border-success/30 bg-success/10 text-success"
          : setupRequired
            ? "border-warning/30 bg-warning/10 text-warning"
            : "border-base-300 bg-base-200 text-base-content/60",
      ].join(" ")}
    >
      <span
        className={[
          "size-1.5 rounded-full",
          connected
            ? "bg-success"
            : setupRequired
              ? "bg-warning"
              : "bg-base-content/40",
        ].join(" ")}
      />
      {connected
        ? "Connected"
        : setupRequired
          ? "Setup required"
          : "Not connected"}
    </span>
  );
}
