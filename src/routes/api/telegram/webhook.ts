import { createFileRoute } from "@tanstack/react-router";
import { handleTelegramWebhook } from "@/server/features/telegram/webhook";

export const Route = createFileRoute("/api/telegram/webhook")({
  server: {
    handlers: {
      POST: async ({ request }: { request: Request }) => {
        return handleTelegramWebhook(request);
      },
    },
  },
});
