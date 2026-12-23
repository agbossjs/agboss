import type { TextSetting } from "../models/model-driver.js";
import { AwsAuth } from "./auth-descriptors.js";
import { awsSettingsOf } from "./auth-settings.js";
import { AwsCredentialSource } from "./aws-credentials.js";
import {
  authenticated,
  type DatabaseAuthContext,
  DatabaseAuthProvider,
  DatabaseAuthSource,
} from "./db-auth-source.js";
import { prefixed, required, resolvedAwsOf, type Resolved } from "./db-auth-resolve.js";
import { REFRESH_AHEAD_MS } from "./refreshing-cache.js";

/**
 * MongoDB's IAM login (#1619): `MONGODB-AWS` takes the keys of the workload's role, `MONGODB-OIDC` an access token
 * of any `DatabaseAuthProvider` (Google's, or your own). The driver hands the source to the `mongodb` client's
 * credential callback, so every new connection of the pool, the change-stream watcher and a migration read the
 * current credential.
 */

/** The keys `MONGODB-AWS` signs with. */
export interface MongoAwsCredentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string | undefined;
}

export interface MongoAwsSource {
  /** The keys of the moment: renewed before they end, one exchange at a time. */
  credentials(): Promise<MongoAwsCredentials>;
  /** How long until the keys held are due for renewal; none while no keys are held or when they never end. */
  nextRefreshInMs(): number | undefined;
}

interface MongoAuthBase {
  readonly kind: "mongo-iam";
  readonly describes: string;
  readonly requiresTls: true;
  readonly parameters: DatabaseAuthProvider["parameters"];
  readonly secrets: DatabaseAuthProvider["secrets"];
}

export interface MongoAwsAuth extends MongoAuthBase {
  readonly mechanism: "MONGODB-AWS";
  createSource(resolved: Resolved, context: DatabaseAuthContext): MongoAwsSource;
}

export interface MongoOidcAuth extends MongoAuthBase {
  readonly mechanism: "MONGODB-OIDC";
  createSource(resolved: Resolved, context: DatabaseAuthContext): DatabaseAuthSource;
}

export type MongoIamOptions =
  | { readonly kind: "aws-iam"; readonly region: TextSetting; readonly auth?: AwsAuth }
  | { readonly kind: "oidc"; readonly tokenProvider: DatabaseAuthProvider };

function awsSourceOf(
  auth: AwsAuth,
  resolved: Resolved,
  context: DatabaseAuthContext,
): MongoAwsSource {
  const keys = new AwsCredentialSource({
    auth: resolvedAwsOf(auth, resolved),
    region: required(resolved, "region"),
    environment: context.environment,
    fetch: context.fetch ?? globalThis.fetch,
    clock: context.clock,
  });
  let endsAt: number | undefined;
  return {
    async credentials() {
      const held = await authenticated("mongo-iam", () => keys.credentials());
      endsAt = held.expiresAt;
      return {
        accessKeyId: held.accessKeyId,
        secretAccessKey: held.secretAccessKey,
        sessionToken: held.sessionToken,
      };
    },
    nextRefreshInMs: () =>
      endsAt === undefined
        ? undefined
        : Math.max(0, endsAt - context.clock.now().getTime() - REFRESH_AHEAD_MS),
  };
}

export function MongoIamAuth(options: Extract<MongoIamOptions, { kind: "aws-iam" }>): MongoAwsAuth;
export function MongoIamAuth(options: Extract<MongoIamOptions, { kind: "oidc" }>): MongoOidcAuth;
export function MongoIamAuth(options: MongoIamOptions): MongoAwsAuth | MongoOidcAuth {
  if (options.kind === "oidc") {
    const { tokenProvider } = options;
    const oidc: MongoOidcAuth = {
      kind: "mongo-iam",
      mechanism: "MONGODB-OIDC",
      describes: `mongo-iam oidc (${tokenProvider.describes})`,
      requiresTls: true,
      parameters: tokenProvider.parameters,
      secrets: tokenProvider.secrets,
      createSource: (resolved, context) => tokenProvider.createSource(resolved, context),
    };
    return Object.freeze(oidc);
  }
  const auth = options.auth ?? AwsAuth.iam();
  const settings = awsSettingsOf(auth);
  const aws: MongoAwsAuth = {
    kind: "mongo-iam",
    mechanism: "MONGODB-AWS",
    describes: `mongo-iam aws (${settings.label})`,
    requiresTls: true,
    parameters: Object.freeze({ region: options.region, ...prefixed("aws.", settings.parameters) }),
    secrets: Object.freeze(prefixed("aws.", settings.secrets)),
    createSource: (resolved, context) => awsSourceOf(auth, resolved, context),
  };
  return Object.freeze(aws);
}
