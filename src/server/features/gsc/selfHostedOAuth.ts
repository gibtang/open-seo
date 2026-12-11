/** Self-hosted Search Console OAuth: a GoogleGrantFlow bound to the GSC
 *  provider (webmasters.readonly). The shared flow owns state signing, token
 *  exchange, and grant upsert; this file only pins the GSC specifics. */
import { GSC_OAUTH_PROVIDER_ID, GSC_OAUTH_SCOPES } from "@/shared/gsc";
import { hasSelfHostedGscConfig } from "./oauth-config";
import { AppError } from "@/server/lib/errors";
import {
  createSelfHostedGoogleGrantFlow,
  type GoogleGrantDescriptor,
} from "@/server/features/google-grant/selfHostedGoogleGrant";

const GSC_GRANT_DESCRIPTOR: GoogleGrantDescriptor = {
  providerId: GSC_OAUTH_PROVIDER_ID,
  scopes: GSC_OAUTH_SCOPES,
  stateKeyPrefix: "openseo:gsc",
  callbackPath: "/api/gsc/oauth/callback",
  displayName: "Search Console",
};

const flow = createSelfHostedGoogleGrantFlow(GSC_GRANT_DESCRIPTOR);

type SelfHostedGscUser = {
  userId: string;
  userEmail: string;
};

export async function createSelfHostedGscAuthorizationUrl(input: {
  user: SelfHostedGscUser;
  callbackURL: string;
  publicOrigin: string;
}) {
  // The GSC connect card surfaces a dedicated setup warning when the Google
  // OAuth client OR BETTER_AUTH_SECRET is missing; keep that gate here.
  if (!(await hasSelfHostedGscConfig())) {
    throw new AppError(
      "AUTH_CONFIG_MISSING",
      "Search Console is not configured. Set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, and BETTER_AUTH_SECRET.",
    );
  }

  return flow.createAuthorizationUrl(input);
}

export async function handleSelfHostedGscOAuthCallback(input: {
  request: Request;
  user: SelfHostedGscUser;
  publicOrigin: string;
}) {
  return flow.handleOAuthCallback(input);
}
