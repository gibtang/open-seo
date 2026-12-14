/**
 * Pure Telegram command parsing and reply shaping for the portfolio-review
 * webhook (issue #2). Commands:
 *   /projects — list the organization's projects
 *   /review <name-or-domain> [cadence] — run a portfolio review now
 *   /runs <name-or-domain> — recent review runs for a project
 *   /help — command list
 * Read/trigger only: the bot can never delete, noindex, merge, or redirect.
 */
import {
  PORTFOLIO_CADENCES,
  type PortfolioCadence,
} from "@/shared/portfolio-review";

type TelegramCommand =
  | { name: "projects"; args: string[] }
  | { name: "review"; args: string[] }
  | { name: "runs"; args: string[] }
  | { name: "help"; args: string[] }
  | { name: "unknown"; args: string[] };

export function parseTelegramCommand(
  text: string | undefined,
): TelegramCommand {
  const parts = (text ?? "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { name: "help", args: [] };
  // Strip the optional @BotName suffix Telegram appends in groups.
  const raw = parts[0].replace(/^\/([^@]+)(@[\w-]+)?$/, "$1").toLowerCase();
  const args = parts.slice(1);
  switch (raw) {
    case "projects":
      return { name: "projects", args };
    case "review":
      return { name: "review", args };
    case "runs":
      return { name: "runs", args };
    case "help":
    case "start":
      return { name: "help", args };
    default:
      return { name: "unknown", args };
  }
}

export function parseReviewCadence(
  arg: string | undefined,
): PortfolioCadence | null {
  if (!arg) return "manual";
  const normalized = arg.toLowerCase();
  return PORTFOLIO_CADENCES.find((cadence) => cadence === normalized) ?? null;
}

export type TelegramProjectRef = {
  id: string;
  name: string;
  domain: string | null;
};

/** Case-insensitive match by domain or name; domain wins over name. Null when
 *  nothing matches (the caller replies with the project list). */
export function matchProject(
  projects: TelegramProjectRef[],
  query: string,
): TelegramProjectRef | null {
  const needle = query
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/$/, "");
  if (!needle) return null;
  return (
    projects.find(
      (project) =>
        project.domain?.toLowerCase() === needle ||
        project.name.toLowerCase() === needle,
    ) ?? null
  );
}

export function helpText(): string {
  return [
    "OpenSEO portfolio review bot (read/trigger only — it never deletes, noindexes, merges, or redirects anything):",
    "",
    "/projects — list projects",
    "/review <name-or-domain> [cadence] — run a review now (cadence: monthly, quarterly, half_yearly, annually, manual)",
    "/runs <name-or-domain> — recent review runs",
    "/help — this list",
  ].join("\n");
}
