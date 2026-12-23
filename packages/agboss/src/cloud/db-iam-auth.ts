import type { TextSetting } from "../models/model-driver.js";
import { CLOUD_PLATFORM_SCOPE } from "../models/gemini/vertex-jwt-auth.js";
import { AwsAuth, GcpAuth } from "./auth-descriptors.js";
import { awsSettingsOf, gcpSettingsOf } from "./auth-settings.js";
import type { DatabaseTokenProvider } from "./db-auth-source.js";
import {
  descriptor,
  googleSourceOf,
  presignedSourceOf,
  refused,
  required,
  type Resolved,
} from "./db-auth-resolve.js";

export type {
  DatabaseAuthContext,
  DatabaseAuthProvider,
  DatabaseTokenProvider,
  DatabaseAuthSource,
} from "./db-auth-source.js";

/**
 * The tokens of a database's IAM login, signed with no SDK (#1619): `RdsIamAuth` (RDS and Aurora), `RedisIamAuth`
 * (ElastiCache over AWS, Memorystore over Google) and `CloudSqlIamAuth`. Each is a frozen descriptor — no network, no
 * crypto, nothing read — until a driver resolves its settings and asks for a source (`createSource`).
 */

/** The scope Cloud SQL's IAM database login asks for. */
const SQL_LOGIN_SCOPE = "https://www.googleapis.com/auth/sqlservice.login";
const DEFAULT_PORTS: Readonly<Record<string, string>> = {
  "postgres:": "5432",
  "postgresql:": "5432",
  "mysql:": "3306",
};

export interface RdsIamOptions {
  readonly region: TextSetting;
  /** Default: the url's host. */
  readonly hostname?: TextSetting;
  /** Default: the url's port, else 5432 for `postgres://` and 3306 for `mysql://`. */
  readonly port?: number | TextSetting;
  /** Default: the url's user, which must not be empty. */
  readonly username?: TextSetting;
  /** Default `AwsAuth.iam()`. */
  readonly auth?: AwsAuth;
}

/** The host, port and user a url gives; a setting wins. Never quotes the url. */
function rdsTarget(url: string, resolved: Resolved): { host: string; username: string } {
  if (!URL.canParse(url)) throw refused("the connection url is not valid");
  const parsed = new URL(url);
  const hostname = resolved.hostname ?? parsed.hostname;
  const port = resolved.port ?? (parsed.port || DEFAULT_PORTS[parsed.protocol]);
  const username = resolved.username ?? decodeURIComponent(parsed.username);
  if (hostname === "") throw refused("the connection url names no host");
  if (port === undefined || port === "")
    throw refused("the connection url names no port and the scheme has no default");
  if (username === "") throw refused("the connection url names no user");
  return { host: `${hostname}:${port}`, username };
}

/** An RDS or Aurora IAM login: a presigned `rds-db:connect` request, as the password. */
export function RdsIamAuth(options: RdsIamOptions): DatabaseTokenProvider {
  const auth = options.auth ?? AwsAuth.iam();
  return descriptor({
    kind: "rds-iam",
    label: "rds-iam",
    parameters: {
      region: options.region,
      hostname: options.hostname,
      port: typeof options.port === "number" ? String(options.port) : options.port,
      username: options.username,
    },
    settings: awsSettingsOf(auth),
    prefix: "aws.",
    createSource: (resolved, context) => {
      const { host, username } = rdsTarget(context.url, resolved);
      return presignedSourceOf(auth, resolved, context, {
        provider: "rds-iam",
        protocol: "https:",
        host,
        query: { Action: "connect", DBUser: username },
        service: "rds-db",
        region: required(resolved, "region"),
      });
    },
  });
}

export type RedisIamOptions =
  | {
      readonly cloud: "aws";
      readonly region: TextSetting;
      /** The ElastiCache replication group or serverless cache the token is for. */
      readonly clusterName: TextSetting;
      readonly userId: TextSetting;
      /** An ElastiCache Serverless cache: AWS signs `ResourceType=ServerlessCache` for it, and refuses a token without. */
      readonly serverless?: boolean;
      readonly auth?: AwsAuth;
    }
  | { readonly cloud: "gcp"; readonly auth?: GcpAuth };

/**
 * An ElastiCache IAM login (a presigned `elasticache:connect` request) or a Memorystore one (an OAuth2 token). Memorystore
 * takes the token for the one user it has, `default`: there is no username to set.
 */
export function RedisIamAuth(options: RedisIamOptions): DatabaseTokenProvider {
  if (options.cloud === "gcp") {
    const auth = options.auth ?? GcpAuth.workloadIdentity();
    return descriptor({
      kind: "redis-iam",
      label: "redis-iam",
      parameters: {},
      settings: gcpSettingsOf(auth),
      prefix: "gcp.",
      createSource: (resolved, context) =>
        googleSourceOf(auth, resolved, context, CLOUD_PLATFORM_SCOPE, "redis-iam"),
    });
  }
  const auth = options.auth ?? AwsAuth.iam();
  return descriptor({
    kind: "redis-iam",
    label: "redis-iam",
    parameters: {
      region: options.region,
      clusterName: options.clusterName,
      userId: options.userId,
    },
    settings: awsSettingsOf(auth),
    prefix: "aws.",
    createSource: (resolved, context) =>
      presignedSourceOf(auth, resolved, context, {
        provider: "redis-iam",
        protocol: "http:",
        host: required(resolved, "clusterName"),
        query: {
          Action: "connect",
          ...(options.serverless === true ? { ResourceType: "ServerlessCache" } : {}),
          User: required(resolved, "userId"),
        },
        service: "elasticache",
        region: required(resolved, "region"),
      }),
  });
}

/** A Cloud SQL IAM login: the workload's OAuth2 token for the `sqlservice.login` scope, whatever scopes `auth` names. */
export function CloudSqlIamAuth(options: { readonly auth?: GcpAuth } = {}): DatabaseTokenProvider {
  const auth = options.auth ?? GcpAuth.workloadIdentity();
  return descriptor({
    kind: "cloud-sql-iam",
    label: "cloud-sql-iam",
    parameters: {},
    settings: gcpSettingsOf(auth),
    prefix: "gcp.",
    createSource: (resolved, context) =>
      googleSourceOf(auth, resolved, context, SQL_LOGIN_SCOPE, "cloud-sql-iam"),
  });
}
