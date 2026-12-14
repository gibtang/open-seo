/** Better Auth providerId for the incremental Google Analytics connection.
 *  Kept in `shared` so both server (auth config, GA4 client) and client
 *  (connect button) can reference it without importing server-only modules.
 *
 *  Google Analytics uses the SAME Google OAuth client as Search Console
 *  (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET) but a distinct providerId — the
 *  grant carries the `analytics.readonly` scope, and a separate grant means
 *  connecting GA4 never invalidates an existing Search Console consent. The
 *  redirect URI `<origin>/api/auth/oauth2/callback/google-analytics` (hosted)
 *  or `<origin>/api/ga4/oauth/callback` (self-hosted) must be registered on
 *  the Google OAuth client. */
export const GA4_OAUTH_PROVIDER_ID = "google-analytics";

export const GA4_OAUTH_SCOPES = [
  "openid",
  "email",
  "profile",
  "https://www.googleapis.com/auth/analytics.readonly",
] as const;

export const GA4_SELF_HOSTED_SETUP_DOCS_URL =
  "https://github.com/every-app/open-seo/blob/main/docs/SELF_HOSTING_GOOGLE_ANALYTICS.md";
