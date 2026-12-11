/**
 * Self-hosted incremental Google OAuth grants (Search Console, Google
 * Analytics). One parameterized flow; each integration instantiates it with
 * its own providerId/scopes so the token exchange, state signing, and grant
 * upsert stay identical across Google connections.
 *
 * Tokens are stored in the better-auth `account` table under the descriptor's
 * providerId and encrypted the same way Better Auth's setTokenUtil does (same
 * key from BETTER_AUTH_SECRET), so getAccessToken decrypts them on read — and
 * so flipping encryptOAuthTokens can never desync the write and read paths.
 */
import { symmetricEncrypt } from "better-auth/crypto";
import { and, eq } from "drizzle-orm";
import { decodeJwt } from "jose";
import { z } from "zod";
import { db } from "@/db";
import { account } from "@/db/schema";
import { getAuth } from "@/lib/auth";
import { AppError } from "@/server/lib/errors";
import { getGscOAuthClientConfig } from "@/server/features/gsc/oauth-config";

const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

export type GoogleGrantDescriptor = {
  /** Better Auth providerId the grant is stored under. */
  providerId: string;
  scopes: readonly string[];
  /** HMAC state-key namespace; unique per provider so a signed state from one
   *  grant flow can never be redeemed on another. */
  stateKeyPrefix: string;
  /** Absolute-path callback this flow answers on (self-hosted only). */
  callbackPath: string;
  /** Human name used in error strings ("Search Console", "Google Analytics"). */
  displayName: string;
};

type SelfHostedGoogleUser = {
  userId: string;
  userEmail: string;
};

const oauthStateSchema = z.object({
  userId: z.string().min(1),
  callbackPath: z.string().min(1),
  exp: z.number().int(),
});

const googleTokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().optional(),
  refresh_token: z.string().optional(),
  scope: z.string().optional(),
  id_token: z.string().optional(),
  token_type: z.string().optional(),
});

const googleIdTokenSchema = z.object({
  sub: z.string().min(1),
});

type GoogleTokenResponse = z.infer<typeof googleTokenResponseSchema>;

function bytesToBase64Url(bytes: Uint8Array) {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

function base64UrlToBytes(value: string) {
  const padded = `${value}${"=".repeat((4 - (value.length % 4)) % 4)}`;
  return Uint8Array.from(
    atob(padded.replaceAll("-", "+").replaceAll("_", "/")),
    (char) => char.charCodeAt(0),
  );
}

async function getStateKey(clientSecret: string, prefix: string) {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(`${prefix}:${clientSecret}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

async function signState(
  payload: string,
  clientSecret: string,
  prefix: string,
) {
  const signature = await crypto.subtle.sign(
    "HMAC",
    await getStateKey(clientSecret, prefix),
    new TextEncoder().encode(payload),
  );
  return bytesToBase64Url(new Uint8Array(signature));
}

function getSafeCallbackPath(callbackURL: string, publicOrigin: string) {
  try {
    const url = new URL(callbackURL, publicOrigin);
    if (url.origin !== publicOrigin) return "/";
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return "/";
  }
}

async function createState(input: {
  clientSecret: string;
  prefix: string;
  userId: string;
  callbackURL: string;
  publicOrigin: string;
}) {
  const payload = bytesToBase64Url(
    new TextEncoder().encode(
      JSON.stringify({
        userId: input.userId,
        callbackPath: getSafeCallbackPath(
          input.callbackURL,
          input.publicOrigin,
        ),
        exp: Date.now() + 10 * 60 * 1_000,
      }),
    ),
  );
  const signature = await signState(payload, input.clientSecret, input.prefix);
  return `${payload}.${signature}`;
}

async function verifyState(
  state: string,
  clientSecret: string,
  prefix: string,
  displayName: string,
) {
  const [payload, signature] = state.split(".");
  if (!payload || !signature) {
    throw new AppError(
      "VALIDATION_ERROR",
      `Invalid ${displayName} OAuth state`,
    );
  }

  const ok = await crypto.subtle.verify(
    "HMAC",
    await getStateKey(clientSecret, prefix),
    base64UrlToBytes(signature),
    new TextEncoder().encode(payload),
  );
  if (!ok) {
    throw new AppError(
      "VALIDATION_ERROR",
      `Invalid ${displayName} OAuth state`,
    );
  }

  const parsed = oauthStateSchema.parse(
    JSON.parse(new TextDecoder().decode(base64UrlToBytes(payload))),
  );
  if (parsed.exp < Date.now()) {
    throw new AppError(
      "VALIDATION_ERROR",
      `Expired ${displayName} OAuth state`,
    );
  }

  return parsed;
}

function accessTokenExpiresAt(tokens: GoogleTokenResponse) {
  return new Date(Date.now() + (tokens.expires_in ?? 3600) * 1_000);
}

function storedScope(
  tokens: GoogleTokenResponse,
  descriptor: GoogleGrantDescriptor,
) {
  return tokens.scope
    ? tokens.scope.trim().split(/\s+/).join(",")
    : descriptor.scopes.join(",");
}

function getGoogleAccountId(tokens: GoogleTokenResponse, displayName: string) {
  if (!tokens.id_token) {
    throw new AppError(
      "VALIDATION_ERROR",
      `Google did not return an ID token for ${displayName}.`,
    );
  }

  return googleIdTokenSchema.parse(decodeJwt(tokens.id_token)).sub;
}

async function upsertGrant(input: {
  user: SelfHostedGoogleUser;
  tokens: GoogleTokenResponse;
  descriptor: GoogleGrantDescriptor;
}) {
  const { descriptor } = input;
  const ctx = await getAuth().$context;
  const encrypt = (value: string) =>
    ctx.options.account?.encryptOAuthTokens
      ? symmetricEncrypt({ key: ctx.secretConfig, data: value })
      : value;
  const googleAccountId = getGoogleAccountId(
    input.tokens,
    descriptor.displayName,
  );

  const existing = await db
    .select({ id: account.id, refreshToken: account.refreshToken })
    .from(account)
    .where(
      and(
        eq(account.userId, input.user.userId),
        eq(account.providerId, descriptor.providerId),
        eq(account.accountId, googleAccountId),
      ),
    )
    .limit(1);

  const accountValues = {
    accountId: googleAccountId,
    providerId: descriptor.providerId,
    userId: input.user.userId,
    accessToken: await encrypt(input.tokens.access_token),
    // A fresh refresh token is encrypted here; an absent one falls back to the
    // already-encrypted value stored on the existing grant.
    refreshToken: input.tokens.refresh_token
      ? await encrypt(input.tokens.refresh_token)
      : (existing[0]?.refreshToken ?? null),
    idToken: input.tokens.id_token
      ? await encrypt(input.tokens.id_token)
      : null,
    accessTokenExpiresAt: accessTokenExpiresAt(input.tokens),
    refreshTokenExpiresAt: null,
    scope: storedScope(input.tokens, descriptor),
    password: null,
  };

  if (existing[0]) {
    await db
      .update(account)
      .set({ ...accountValues, updatedAt: new Date() })
      .where(eq(account.id, existing[0].id));
    return;
  }

  await db.insert(account).values({
    id: crypto.randomUUID(),
    ...accountValues,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
}

async function exchangeCode(input: {
  code: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  displayName: string;
}) {
  const response = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code: input.code,
      client_id: input.clientId,
      client_secret: input.clientSecret,
      redirect_uri: input.redirectUri,
      grant_type: "authorization_code",
    }),
  });

  if (!response.ok) {
    throw new AppError(
      "VALIDATION_ERROR",
      `Google rejected the ${input.displayName} authorization code.`,
    );
  }

  return googleTokenResponseSchema.parse(await response.json());
}

export function createSelfHostedGoogleGrantFlow(
  descriptor: GoogleGrantDescriptor,
) {
  async function createAuthorizationUrl(input: {
    user: SelfHostedGoogleUser;
    callbackURL: string;
    publicOrigin: string;
  }) {
    const config = await getGscOAuthClientConfig();
    if (!config) {
      throw new AppError(
        "AUTH_CONFIG_MISSING",
        `${descriptor.displayName} is not configured. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET (self-hosted ${descriptor.displayName} also needs BETTER_AUTH_SECRET).`,
      );
    }

    const redirectUri = `${input.publicOrigin}${descriptor.callbackPath}`;
    const state = await createState({
      clientSecret: config.clientSecret,
      prefix: descriptor.stateKeyPrefix,
      userId: input.user.userId,
      callbackURL: input.callbackURL,
      publicOrigin: input.publicOrigin,
    });
    const url = new URL(GOOGLE_AUTH_URL);
    url.searchParams.set("client_id", config.clientId);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", descriptor.scopes.join(" "));
    url.searchParams.set("access_type", "offline");
    url.searchParams.set("prompt", "select_account consent");
    url.searchParams.set("state", state);

    return url.toString();
  }

  async function handleOAuthCallback(input: {
    request: Request;
    user: SelfHostedGoogleUser;
    publicOrigin: string;
  }) {
    const config = await getGscOAuthClientConfig();
    if (!config) {
      return new Response(
        `Missing Google OAuth configuration for ${descriptor.displayName}`,
        { status: 500 },
      );
    }

    const url = new URL(input.request.url);
    const stateParam = url.searchParams.get("state");
    if (!stateParam) {
      return new Response("Missing OAuth state", { status: 400 });
    }

    const state = await verifyState(
      stateParam,
      config.clientSecret,
      descriptor.stateKeyPrefix,
      descriptor.displayName,
    );
    if (state.userId !== input.user.userId) {
      return new Response("OAuth user mismatch", { status: 403 });
    }

    // state.callbackPath is a validated same-origin relative path
    // (getSafeCallbackPath). Redirect with a *relative* Location so the browser
    // resolves it against the real request origin — this avoids trusting
    // x-forwarded-host for the final hop.
    const redirectToCallback = () =>
      new Response(null, {
        status: 303,
        headers: { Location: state.callbackPath },
      });

    if (url.searchParams.get("error")) {
      return redirectToCallback();
    }

    const code = url.searchParams.get("code");
    if (!code) {
      return new Response("Missing OAuth code", { status: 400 });
    }

    const tokens = await exchangeCode({
      code,
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      redirectUri: `${input.publicOrigin}${descriptor.callbackPath}`,
      displayName: descriptor.displayName,
    });
    await upsertGrant({ user: input.user, tokens, descriptor });

    return redirectToCallback();
  }

  return { createAuthorizationUrl, handleOAuthCallback };
}
