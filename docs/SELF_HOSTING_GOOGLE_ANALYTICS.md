# Self-hosting Google Analytics (GA4)

Google Analytics reporting runs on the Google Analytics **Data API v1beta**
(`properties.runReport`, scope `https://www.googleapis.com/auth/analytics.readonly`).
It gives OpenSEO per-URL sessions, engagement, and key events (conversions)
alongside Search Console — GSC alone cannot show whether a page converts.

## Requirements

Same Google OAuth client as Search Console plus your existing
`BETTER_AUTH_SECRET`:

- `GOOGLE_CLIENT_ID`
- `GOOGLE_CLIENT_SECRET`
- `BETTER_AUTH_SECRET` (≥ 32 chars — encrypts the stored OAuth tokens)

GA4 uses its own provider (`google-analytics`), so connecting it never
disturbs an existing Search Console consent.

## Register the redirect URI

Add the callback for your deployment to the Google OAuth client's
**Authorized redirect URIs**:

- Self-hosted (manual flow): `https://YOUR-OPENSEO-HOST/api/ga4/oauth/callback`
- Hosted Better Auth flow: `https://YOUR-OPENSEO-HOST/api/auth/oauth2/callback/google-analytics`

(If Search Console already works, its redirect URI is registered the same way;
GA4 adds one more.)

## Connect a property

Project settings → **Google Analytics 4** → _Connect with Google_ → pick the
GA4 property. The connection stores the numeric property id; the connector's
grant must have at least Viewer access on that property.

## What you get

- `get_ga4_report` MCP tool (per-URL metrics/conversions, any GA4 dimension/
  metric combination from the whitelisted set).
- GA4 sessions/engaged sessions/key events feed the content-lifecycle verdict
  engine. When GA4 is not connected, lifecycle recommendations mark GA4 data
  **unverified** — they never treat missing GA4 data as zero, and they will
  not recommend PRUNE without a verified no-conversions reading.
