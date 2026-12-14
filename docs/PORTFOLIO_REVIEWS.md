# Recurring portfolio SEO reviews

This implements the single recurring SEO content-lifecycle task for the
launched-site portfolio (portfolio issue #2) inside OpenSEO.

## Cadence

| Cadence     | Schedule        | What the run does                                                                                                     |
| ----------- | --------------- | --------------------------------------------------------------------------------------------------------------------- |
| Monthly     | every ~30 days  | Data review: sync URL inventory, collect GSC + GA4 90-day page data, record source availability. No verdict writes.   |
| Quarterly   | every ~91 days  | Monthly + **lifecycle verdicts**: KEEP/UPDATE/MERGE/PRUNE/INVESTIGATE per URL with decay and cannibalisation signals. |
| Half-yearly | every ~183 days | Quarterly + revisit merge/prune candidates.                                                                           |
| Annually    | every ~365 days | Quarterly + strategy re-assessment inputs.                                                                            |
| Weekly      | —               | Publishing quota (human work, not a data review) — out of the automated schedule by design.                           |

Every project (non-archived) is armed automatically with all four schedules on
the first cron tick after creation; first runs are staggered (monthly in 7
days, quarterly in 30, half-yearly in 90, annually in 180). Operators can
disable any schedule via the portfolio review MCP tools or Telegram.

## Rules baked into the engine

- Never recommend deletion from age or zero traffic alone: PRUNE requires a
  real decayed-demand signal (≥30 previous-window clicks collapsing to ≤20%)
  **and** verified zero conversions **and** an established page.
- Unavailable external data is recorded **unverified**, never zero. GSC or GA4
  being disconnected downgrades verdicts (e.g. PRUNE → INVESTIGATE), it never
  fabricates readings.
- 301 only for a genuinely relevant replacement; otherwise 404/410. This is a
  human decision.

## Human approval controls

Destructive recommendations (PRUNE, MERGE) are created in the
`pending_approval` state and **nothing executes them**:

- No code path in OpenSEO deletes, noindexes, merges, or redirects content.
- Approval happens in the dashboard (Project settings → Content lifecycle) and
  only records who signed off and when.
- The MCP lifecycle tools are read-only by design; an agent can never approve
  its own recommendation.

## Run logging

Every run — cron, Telegram, MCP, or manual — writes a
`portfolio_review_runs` row containing the **full payload** (inputs,
per-source availability, verdict counts, recommendations) and, on failure, the
**full error payload** (`error_json` + `error_message`). Reads:
`get_portfolio_review_runs` MCP tool or Telegram `/runs`.

## Telegram bot

The bot runs reviews on demand and posts evidence into the chat (this is how
each scheduled review is driven per the portfolio issue):

1. Create a bot with @BotFather → `TELEGRAM_BOT_TOKEN`.
2. Choose a long random `TELEGRAM_WEBHOOK_SECRET`.
3. Set `TELEGRAM_ORGANIZATION_ID` (the OpenSEO organization whose projects the
   bot may see) and `TELEGRAM_ALLOWED_CHAT_IDS` (**required** — the webhook
   fails closed without an allowlist, because commands read organization data).
4. Register the webhook:

```
curl "https://api.telegram.org/bot<TOKEN>/setWebhook" \
  -d "url=https://YOUR-OPENSEO-HOST/api/telegram/webhook" \
  -d "secret_token=<TELEGRAM_WEBHOOK_SECRET>"
```

Commands:

- `/projects` — list projects
- `/review <name-or-domain> [cadence]` — run a review now and post the verdict
  summary, recommendation count, and per-source data availability
- `/runs <name-or-domain>` — recent runs with status and errors
- `/help`

The bot can only read data and trigger reviews; it can never delete,
noindex, merge, redirect, or approve anything.
