/**
 * Telegram webhook for the recurring portfolio review program (issue #2).
 *
 * POST /api/telegram/webhook — Telegram delivers bot commands here; the bot
 * runs reviews on demand and posts the evidence back to the chat. Setup is
 * documented in docs/PORTFOLIO_REVIEWS.md (bot token, webhook secret via
 * setWebhook's secret_token, org + chat allowlist).
 *
 * Safety: commands can only READ data and TRIGGER reviews. Nothing in this
 * route deletes, noindexes, merges, redirects, or approves anything.
 */
import { z } from "zod";
import { getOptionalEnvValue } from "@/server/lib/runtime-env";
import { ProjectRepository } from "@/server/features/projects/repositories/ProjectRepository";
import { PortfolioReviewService } from "@/server/features/portfolio-review/services/PortfolioReviewService";
import { PortfolioReviewRepository } from "@/server/features/portfolio-review/repositories/PortfolioReviewRepository";
import {
  matchProject,
  parseReviewCadence,
  parseTelegramCommand,
  helpText,
  type TelegramProjectRef,
} from "@/server/features/telegram/commands";
import {
  parseTelegramChatIds,
  sendTelegramMessage,
} from "@/server/features/telegram/telegramClient";

const telegramUpdateSchema = z.object({
  message: z
    .object({
      chat: z.object({ id: z.union([z.number(), z.string()]) }),
      text: z.string().optional(),
    })
    .optional(),
});

// Shape of the payload PortfolioReviewService writes; validated, not cast.
const runPayloadSchema = z.object({
  evaluatedUrls: z.number().default(0),
  insertedRecommendations: z.number().default(0),
  verdictCounts: z.record(z.string(), z.number()).default({}),
  sources: z
    .record(
      z.string(),
      z.object({
        available: z.boolean().optional(),
        detail: z.string().nullable().optional(),
      }),
    )
    .default({}),
});

function webhookConfigured(config: {
  botToken?: string;
  secret?: string;
  organizationId?: string;
  allowedChats: string[];
}): boolean {
  // Fail closed: the allowlist is REQUIRED, because every command reads or
  // acts on the whole organization's portfolio data. An unset allowlist must
  // disable the webhook, never open it to any chat that finds the URL.
  return Boolean(
    config.botToken &&
    config.secret &&
    config.organizationId &&
    config.allowedChats.length > 0,
  );
}

async function handleCommand(
  command: ReturnType<typeof parseTelegramCommand>,
  organizationId: string,
): Promise<string> {
  const projects = await ProjectRepository.listProjects(organizationId);
  const refs: TelegramProjectRef[] = projects.map((project) => ({
    id: project.id,
    name: project.name,
    domain: project.domain,
  }));

  switch (command.name) {
    case "help":
    case "unknown":
      return helpText();

    case "projects": {
      if (refs.length === 0) return "No projects in this organization.";
      return refs
        .map(
          (project) =>
            `- ${project.name}: ${project.domain ?? "(no domain)"} (${project.id})`,
        )
        .join("\n");
    }

    case "review": {
      const [target, cadenceArg] = command.args;
      if (!target) {
        return "Usage: /review <name-or-domain> [cadence]\nCadences: monthly, quarterly, half_yearly, annually, manual";
      }
      const cadence = parseReviewCadence(cadenceArg);
      if (cadence === null) {
        return `Unknown cadence "${cadenceArg}". Use: monthly, quarterly, half_yearly, annually, manual`;
      }
      const project = matchProject(refs, target);
      if (!project) {
        return `No project matches "${target}". Projects:\n${refs.map((ref) => `- ${ref.name}: ${ref.domain ?? "(no domain)"}`).join("\n")}`;
      }

      const run = await PortfolioReviewService.runForProject({
        projectId: project.id,
        organizationId,
        cadence,
        trigger: "telegram",
        triggeredBy: "telegram",
      });

      if (run.errorMessage) {
        return `Review ${run.id} FAILED: ${run.errorMessage}`;
      }

      const payload = runPayloadSchema.parse(run.payload);
      const verdictSummary = Object.entries(payload.verdictCounts)
        .map(([verdict, count]) => `${verdict}: ${count}`)
        .join(", ");
      const sourceSummary = Object.entries(payload.sources)
        .map(
          ([name, status]) =>
            `${name}: ${status.available ? "verified" : `unverified${status.detail ? ` (${status.detail})` : ""}`}`,
        )
        .join(", ");

      return [
        `Review ${run.id} completed (${cadence}) for ${project.name}.`,
        `URLs evaluated: ${payload.evaluatedUrls}${verdictSummary ? ` — ${verdictSummary}` : ""}`,
        `New recommendations: ${payload.insertedRecommendations} (destructive ones await human approval in the dashboard).`,
        `Data: ${sourceSummary}`,
      ].join("\n");
    }

    case "runs": {
      const target = command.args[0];
      if (!target) return "Usage: /runs <name-or-domain>";
      const project = matchProject(refs, target);
      if (!project) {
        return `No project matches "${target}". Use /projects to list.`;
      }
      const runs = await PortfolioReviewRepository.listRuns(project.id, 5);
      if (runs.length === 0) {
        return `No review runs for ${project.name} yet. Use /review ${project.domain ?? project.name} to run one.`;
      }
      return runs
        .map(
          (run) =>
            `- ${run.startedAt} ${run.cadence} (${run.trigger}): ${run.status}${run.errorMessage ? ` — ${run.errorMessage}` : ""}`,
        )
        .join("\n");
    }
  }
}

export async function handleTelegramWebhook(
  request: Request,
): Promise<Response> {
  const config = {
    botToken: await getOptionalEnvValue("TELEGRAM_BOT_TOKEN"),
    secret: await getOptionalEnvValue("TELEGRAM_WEBHOOK_SECRET"),
    organizationId: await getOptionalEnvValue("TELEGRAM_ORGANIZATION_ID"),
    allowedChats: parseTelegramChatIds(
      await getOptionalEnvValue("TELEGRAM_ALLOWED_CHAT_IDS"),
    ),
  };

  if (!webhookConfigured(config)) {
    return new Response(
      "Telegram integration not configured. Set TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET, TELEGRAM_ORGANIZATION_ID, and TELEGRAM_ALLOWED_CHAT_IDS (required — the webhook fails closed without it). See docs/PORTFOLIO_REVIEWS.md.",
      { status: 503 },
    );
  }

  // Telegram sets this header to the secret_token given in setWebhook; it is
  // the only authentication on this route.
  const providedSecret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
  if (providedSecret !== config.secret) {
    return new Response("Forbidden", { status: 403 });
  }

  const update = telegramUpdateSchema.safeParse(await request.json());
  const message = update.success ? update.data.message : undefined;
  const chatId = message?.chat.id;
  if (!message || chatId === undefined) {
    // Not a chat message (edits, callbacks): acknowledge so Telegram stops
    // retrying the delivery.
    return new Response("OK");
  }
  const chatKey = String(chatId);
  if (!config.allowedChats.includes(chatKey)) {
    // Fail closed: only allowlisted chats may read org data or trigger runs.
    return new Response("OK");
  }

  const command = parseTelegramCommand(message.text);
  let reply: string;
  try {
    reply = await handleCommand(command, config.organizationId!);
  } catch (error) {
    reply = `Command failed: ${error instanceof Error ? error.message : String(error)}`;
  }

  const delivery = await sendTelegramMessage({
    botToken: config.botToken!,
    chatId: chatKey,
    text: reply,
  });

  // Telegram retries non-2xx webhooks; the message outcome must not turn a
  // processed update into a retry loop.
  return new Response(JSON.stringify({ ok: true, delivered: delivery.ok }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}
