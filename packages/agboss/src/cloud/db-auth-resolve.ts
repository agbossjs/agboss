import { ConfigError } from "../core/error-families/config-errors.js";
import type { TextSetting } from "../models/model-driver.js";
import type { AwsAuth, GcpAuth } from "./auth-descriptors.js";
import type { AuthSettings } from "./auth-settings.js";
import { AwsCredentialSource, type ResolvedAwsAuth } from "./aws-credentials.js";
import { presignAwsUrl } from "./aws-sigv4.js";
import {
  databaseAuthSourceOf,
  type DatabaseAuthContext,
  type DatabaseTokenProvider,
  type DatabaseAuthSource,
} from "./db-auth-source.js";
import { GcpTokenSource, type ResolvedGcpAuth } from "./gcp-auth.js";
import { RefreshingCache } from "./refreshing-cache.js";

/** What a database IAM provider resolves its settings into, and the sources it builds (#1619). */

export type Resolved = Readonly<Record<string, string | undefined>>;

/** AWS fixes the validity of an RDS and an ElastiCache token at 15 minutes: the cloud's number, not a choice of ours. */
const AWS_TOKEN_SECONDS = 900;

export const refused = (what: string): ConfigError.Option =>
  new ConfigError.Option({ message: `database IAM auth: ${what}` });

export function required(resolved: Resolved, key: string): string {
  const value = resolved[key];
  if (value === undefined || value === "") throw refused(`${key} is not set`);
  return value;
}

export const prefixed = (
  prefix: string,
  fields: Readonly<Record<string, unknown>>,
): Record<string, never> =>
  Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [`${prefix}${key}`, value]),
  ) as Record<string, never>;

export function descriptor(spec: {
  readonly kind: "rds-iam" | "cloud-sql-iam" | "redis-iam";
  readonly label: string;
  readonly parameters: Readonly<Record<string, TextSetting | undefined>>;
  readonly settings: AuthSettings;
  readonly prefix: string;
  readonly createSource: DatabaseTokenProvider["createSource"];
}): DatabaseTokenProvider {
  const own = Object.entries(spec.parameters).filter(([, value]) => value !== undefined) as [
    string,
    TextSetting,
  ][];
  const credentials =
    spec.settings.apiKey === undefined ? {} : { credentials: spec.settings.apiKey };
  return Object.freeze({
    kind: spec.kind,
    describes: `${spec.label} (${spec.settings.label})`,
    requiresTls: true,
    parameters: Object.freeze({
      ...Object.fromEntries(own),
      ...prefixed(spec.prefix, spec.settings.parameters),
    }),
    secrets: Object.freeze(prefixed(spec.prefix, { ...spec.settings.secrets, ...credentials })),
    createSource: spec.createSource,
  });
}

/** The `AwsAuth` with the settings and secrets the driver read. */
export function resolvedAwsOf(auth: AwsAuth, resolved: Resolved): ResolvedAwsAuth {
  if (auth.kind === "iam")
    return {
      kind: "iam",
      roleArn: resolved["aws.roleArn"],
      externalId: resolved["aws.externalId"],
      roleSessionName: resolved["aws.roleSessionName"],
      metadataTimeout: auth.metadataTimeout,
      exchangeTimeout: auth.exchangeTimeout,
    };
  return {
    kind: "credentials",
    keys: {
      accessKeyId: required(resolved, "aws.accessKeyId"),
      secretAccessKey: required(resolved, "aws.secretAccessKey"),
      sessionToken: resolved["aws.sessionToken"],
    },
  };
}

export function resolvedGcpOf(auth: GcpAuth, resolved: Resolved, scope: string): ResolvedGcpAuth {
  if (auth.kind === "workload-identity")
    return {
      kind: auth.kind,
      serviceAccountEmail: resolved["gcp.serviceAccountEmail"],
      scopes: [scope],
      metadataTimeout: auth.metadataTimeout,
    };
  return {
    kind: auth.kind,
    credentials: required(resolved, "gcp.credentials"),
    tokenUrl: resolved["gcp.tokenUrl"],
    scopes: [scope],
    exchangeTimeout: auth.exchangeTimeout,
  };
}

/** Where a presigned token goes and what it asks. */
export interface Presigned {
  /** The login, for `DatabaseAuthFailed`. */
  readonly provider: string;
  readonly protocol: "https:" | "http:";
  readonly host: string;
  readonly query: Readonly<Record<string, string>>;
  readonly service: "rds-db" | "elasticache";
  readonly region: string;
}

/** A source of AWS presigned tokens: signed with the keys the chain finds, valid as long as they are. */
export function presignedSourceOf(
  auth: AwsAuth,
  resolved: Resolved,
  context: DatabaseAuthContext,
  target: Presigned,
): DatabaseAuthSource {
  const keys = new AwsCredentialSource({
    auth: resolvedAwsOf(auth, resolved),
    region: target.region,
    environment: context.environment,
    fetch: context.fetch ?? globalThis.fetch,
    clock: context.clock,
  });
  const cache = new RefreshingCache(async () => {
    const held = await keys.credentials();
    const now = context.clock.now();
    const url = presignAwsUrl(
      { method: "GET", path: "/", now, expiresInSeconds: AWS_TOKEN_SECONDS, ...target },
      held,
    );
    const tokenMs = AWS_TOKEN_SECONDS * 1000;
    const lifetimeMs =
      held.expiresAt === undefined ? tokenMs : Math.min(tokenMs, held.expiresAt - now.getTime());
    return { value: `${target.host}${url.pathname}${url.search}`, lifetimeMs };
  }, context.clock);
  return databaseAuthSourceOf(target.provider, () => cache.get(), {
    rejected: (token) => {
      cache.rejected((held) => held === token);
    },
    remainingMs: () => cache.remainingMs(),
  });
}

/** A source of Google OAuth2 tokens for `scope`. */
export function googleSourceOf(
  auth: GcpAuth,
  resolved: Resolved,
  context: DatabaseAuthContext,
  scope: string,
  provider: string,
): DatabaseAuthSource {
  const source = new GcpTokenSource({
    auth: resolvedGcpOf(auth, resolved, scope),
    fetch: context.fetch ?? globalThis.fetch,
    clock: context.clock,
  });
  return databaseAuthSourceOf(provider, () => source.token(), {
    rejected: (token) => {
      source.rejected(token);
    },
    remainingMs: () => source.remainingMs(),
  });
}
