/** Google Analytics uses the same Google OAuth client (and BETTER_AUTH_SECRET
 *  requirement) as Search Console; the readiness check lives with the Google
 *  OAuth client config in the GSC feature. Re-exported here so GA4 callers
 *  don't reach into the gsc module directly. */
export { hasSelfHostedGscConfig as hasSelfHostedGa4AuthorizationConfig } from "@/server/features/gsc/oauth-config";
