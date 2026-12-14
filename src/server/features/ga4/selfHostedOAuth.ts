/** Self-hosted Google Analytics OAuth: a GoogleGrantFlow bound to the GA4
 *  provider (analytics.readonly). Mirrors the Search Console flow; only the
 *  provider descriptor differs. */
import { AppError } from "@/server/lib/errors";
import { GA4_OAUTH_PROVIDER_ID, GA4_OAUTH_SCOPES } from "@/shared/ga4";
import { hasSelfHostedGa4AuthorizationConfig } from "./oauth-config";
import {
  createSelfHostedGoogleGrantFlow,
  type GoogleGrantDescriptor,
} from "@/server/features/google-grant/selfHostedGoogleGrant";

const GA4_GRANT_DESCRIPTOR: GoogleGrantDescriptor = {
  providerId: GA4_OAUTH_PROVIDER_ID,
  scopes: GA4_OAUTH_SCOPES,
  stateKeyPrefix: "openseo:ga4",
  callbackPath: "/api/ga4/oauth/callback",
  displayName: "Google Analytics",
};

const flow = createSelfHostedGoogleGrantFlow(GA4_GRANT_DESCRIPTOR);

type SelfHostedGa4User = {
  userId: string;
  userEmail: string;
};

export async function createSelfHostedGa4AuthorizationUrl(input: {
  user: SelfHostedGa4User;
  callbackURL: string;
  publicOrigin: string;
}) {
  // GA4 tokens are encrypted at rest and refreshed through Better Auth, so the
  // same BETTER_AUTH_SECRET requirement as Search Console applies.
  if (!(await hasSelfHostedGa4AuthorizationConfig())) {
    throw new AppError(
      "AUTH_CONFIG_MISSING",
      "Google Analytics is not configured. Set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, and BETTER_AUTH_SECRET.",
    );
  }

  return flow.createAuthorizationUrl(input);
}

export async function handleSelfHostedGa4OAuthCallback(input: {
  request: Request;
  user: SelfHostedGa4User;
  publicOrigin: string;
}) {
  return flow.handleOAuthCallback(input);
}
