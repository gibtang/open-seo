import { z } from "zod";

/** Minimal Telegram Bot API client: just what the review webhook needs.
 *  Token comes from TELEGRAM_BOT_TOKEN (secret). */
const TELEGRAM_API_BASE = "https://api.telegram.org";

const sendMessageResponseSchema = z.object({
  ok: z.boolean(),
  description: z.string().optional(),
});

export function parseTelegramChatIds(csv: string | undefined): string[] {
  if (!csv) return [];
  return csv
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
}

export async function sendTelegramMessage(input: {
  botToken: string;
  chatId: string;
  text: string;
}): Promise<{ ok: boolean; description?: string }> {
  // Telegram message length cap; long reviews get chunked at 3_500 to leave
  // headroom under the 4_096 hard limit.
  const chunks: string[] = [];
  let remaining = input.text;
  while (remaining.length > 0) {
    chunks.push(remaining.slice(0, 3_500));
    remaining = remaining.slice(3_500);
  }

  const outcomes: Array<{ ok: boolean; description?: string }> = [];
  for (const chunk of chunks) {
    const response = await fetch(
      `${TELEGRAM_API_BASE}/bot${input.botToken}/sendMessage`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: input.chatId,
          text: chunk,
          // Plain text (no parse_mode): review payloads contain user content
          // and URLs whose HTML entities must never be interpreted.
          disable_web_page_preview: true,
        }),
        signal: AbortSignal.timeout(15_000),
      },
    );
    const data = sendMessageResponseSchema.safeParse(await response.json());
    outcomes.push(
      data.success
        ? data.data
        : { ok: false, description: `HTTP ${response.status}` },
    );
  }
  const failed = outcomes.find((outcome) => !outcome.ok);
  return failed ?? { ok: true };
}
