import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { account } from "@/db/schema";
import { GA4_OAUTH_PROVIDER_ID } from "@/shared/ga4";
import { AppError } from "@/server/lib/errors";
import {
  createGa4Client,
  Ga4ApiError,
  Ga4TokenError,
  type Ga4PropertySummary,
  type Ga4RunReportRequest,
} from "@/server/lib/ga4Client";
import {
  buildGa4ReportRequest,
  toGa4NamedRows,
  type Ga4ReportInput,
} from "@/server/features/ga4/ga4Report";
import {
  Ga4ConnectionRepository,
  type Ga4Connection,
} from "@/server/features/ga4/repositories/Ga4ConnectionRepository";

type Ga4ReportResult = {
  propertyId: string;
  propertyName: string | null;
  connectedBy: string | null;
  request: Ga4RunReportRequest;
  rows: Array<Record<string, string | number>>;
};

/** Thrown when a project has no connected GA4 property. */
export class Ga4NotConnectedError extends Error {
  constructor(public readonly projectId: string) {
    super("Google Analytics is not connected for this project");
    this.name = "Ga4NotConnectedError";
  }
}

/** Expected ways a stored grant fails to reach Google Analytics: no token
 *  could be minted, or Google rejected the call (401/403). These surface a
 *  reconnect prompt without fault logging. */
function isExpectedGa4GrantFailure(error: unknown): boolean {
  if (error instanceof Ga4TokenError) return true;
  return (
    error instanceof Ga4ApiError &&
    (error.status === 401 || error.status === 403)
  );
}

async function getConnection(projectId: string): Promise<Ga4Connection | null> {
  return Ga4ConnectionRepository.getByProjectId(projectId);
}

async function getConnectionForProject(
  projectId: string,
): Promise<Ga4Connection> {
  const connection = await getConnection(projectId);
  if (!connection) throw new Ga4NotConnectedError(projectId);
  return connection;
}

/** Whether this user has linked a google-analytics grant (regardless of
 *  whether they've picked a property yet). Drives the connect-vs-pick UI. */
async function userHasGrant(userId: string): Promise<boolean> {
  const rows = await db
    .select({ id: account.id })
    .from(account)
    .where(
      and(
        eq(account.userId, userId),
        eq(account.providerId, GA4_OAUTH_PROVIDER_ID),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

async function listGrantsForUser(userId: string) {
  return db
    .select({ id: account.id, accountId: account.accountId })
    .from(account)
    .where(
      and(
        eq(account.userId, userId),
        eq(account.providerId, GA4_OAUTH_PROVIDER_ID),
      ),
    );
}

type Ga4PropertyListResult = {
  accounts: Array<{
    accountId: string;
    email: string | null;
    requiresReconnect: boolean;
    properties: Ga4PropertySummary[];
  }>;
};

/** Every GA4 property across the user's google-analytics grants, grouped by
 *  Google account (mirrors listSitesForUserWithGrantStatus for GSC). */
async function listPropertiesForUserWithGrantStatus(
  userId: string,
): Promise<Ga4PropertyListResult> {
  const grants = await listGrantsForUser(userId);
  const accounts = await Promise.all(
    grants.map(async (grant) => {
      const client = createGa4Client({
        userId,
        ga4AccountId: grant.accountId,
      });

      try {
        const properties = await client.listProperties();
        let email: string | null = null;
        try {
          email = await client.getUserInfoEmail();
        } catch {
          email = null;
        }
        return {
          accountId: grant.accountId,
          email,
          requiresReconnect: false,
          properties,
        };
      } catch (error) {
        if (!isExpectedGa4GrantFailure(error)) {
          console.error(
            "Failed to list Google Analytics properties for account",
            grant.accountId,
            error,
          );
        }
        return {
          accountId: grant.accountId,
          email: null,
          requiresReconnect: true,
          properties: [],
        };
      }
    }),
  );
  return { accounts };
}

/** Map a GA4 property to a project. Rejects properties not present on the
 *  connector's grant (the picker only lists those, so this guards a forged
 *  or stale selection). */
async function setProperty(input: {
  projectId: string;
  organizationId: string;
  propertyId: string;
  propertyName: string | null;
  accountId: string;
  userId: string;
}): Promise<Ga4Connection> {
  const grants = await listGrantsForUser(input.userId);
  if (!grants.some((grant) => grant.accountId === input.accountId)) {
    throw new AppError(
      "NOT_FOUND",
      "That Google account isn't connected to your OpenSEO account.",
    );
  }

  const client = createGa4Client({
    userId: input.userId,
    ga4AccountId: input.accountId,
  });
  const properties = await client.listProperties();
  const match = properties.find(
    (property) => property.propertyId === input.propertyId,
  );
  if (!match) {
    throw new AppError(
      "NOT_FOUND",
      "That Google Analytics property isn't available on your connected Google account.",
    );
  }

  let connectedAccountEmail: string | null = null;
  try {
    connectedAccountEmail = await client.getUserInfoEmail();
  } catch {
    connectedAccountEmail = null;
  }
  return Ga4ConnectionRepository.upsert({
    projectId: input.projectId,
    organizationId: input.organizationId,
    propertyId: input.propertyId,
    propertyName: input.propertyName ?? match.displayName,
    connectedByUserId: input.userId,
    ga4AccountId: input.accountId,
    connectedAccountEmail,
  });
}

async function unlinkUserGrant(
  userId: string,
  ga4AccountId: string,
): Promise<void> {
  await db
    .delete(account)
    .where(
      and(
        eq(account.userId, userId),
        eq(account.providerId, GA4_OAUTH_PROVIDER_ID),
        eq(account.accountId, ga4AccountId),
      ),
    );
}

async function disconnect(input: {
  projectId: string;
  userId: string;
}): Promise<void> {
  const connection = await Ga4ConnectionRepository.getByProjectId(
    input.projectId,
  );
  await Ga4ConnectionRepository.deleteByProjectId(input.projectId);
  if (
    connection?.ga4AccountId &&
    connection.connectedByUserId === input.userId
  ) {
    const stillUsed = await Ga4ConnectionRepository.existsForConnectorAccount(
      input.userId,
      connection.ga4AccountId,
    );
    if (!stillUsed) {
      await unlinkUserGrant(input.userId, connection.ga4AccountId);
    }
  }
}

/** Data API `runReport` for the project's connected property. Rows come back
 *  keyed by dimension/metric name (never column order). */
async function getReport(input: Ga4ReportInput): Promise<Ga4ReportResult> {
  const connection = await getConnectionForProject(input.projectId);
  const request = buildGa4ReportRequest(input);
  const client = createGa4Client({
    userId: connection.connectedByUserId,
    ga4AccountId: connection.ga4AccountId ?? undefined,
  });
  const response = await client.runReport(connection.propertyId, request);
  return {
    propertyId: connection.propertyId,
    propertyName: connection.propertyName,
    connectedBy: connection.connectedAccountEmail,
    request,
    rows: toGa4NamedRows(request, response),
  };
}

export const Ga4Service = {
  getConnection,
  getConnectionForProject,
  userHasGrant,
  listPropertiesForUserWithGrantStatus,
  setProperty,
  disconnect,
  getReport,
} as const;
