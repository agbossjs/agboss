import { systemClock } from "../infrastructure/clock.js";
import type { TextSetting } from "../models/model-driver.js";
import { AwsAuth } from "./auth-descriptors.js";
import { awsSettingsOf } from "./auth-settings.js";
import { AwsCredentialSource } from "./aws-credentials.js";
import {
  authenticated,
  type DatabaseAuthContext,
  type DatabaseAuthSource,
  type DatabaseTokenProvider,
} from "./db-auth-source.js";
import { prefixed, regionOf, resolvedAwsOf } from "./db-auth-resolve.js";

/**
 * MongoDB's IAM login (#1619): `MONGODB-AWS` takes the keys of the workload's role, `MONGODB-OIDC` an access token
 * of any `DatabaseTokenProvider` (Google's, or your own). The driver hands the source to the `mongodb` client's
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
  /** Makes sure keys with time left are held before a connect. */
  warm(): Promise<MongoAwsCredentials>;
  /** The server refused the keys with this access key id: they are not used again, the next call gets new ones. */
  rejected(accessKeyId: string): void;
  /** How long the held keys still live; none while none are held or when they never end. */
  remainingMs(): number | undefined;
  /** How long until the keys held are due for renewal; none while no keys are held or when they never end. */
  nextRefreshInMs(): number | undefined;
}

export interface MongoAwsAuth extends Pick<
  DatabaseTokenProvider,
  "describes" | "parameters" | "secrets"
> {
  readonly kind: "mongo-iam";
  readonly requiresTls: true;
  /** The server's `MONGODB-AWS`. */
  readonly mechanism: "aws-iam";
  createSource(
    resolved: Readonly<Record<string, string | undefined>>,
    context: DatabaseAuthContext,
  ): MongoAwsSource;
}

export interface MongoOidcAuth extends Pick<
  DatabaseTokenProvider,
  "describes" | "parameters" | "secrets"
> {
  readonly kind: "mongo-iam";
  readonly requiresTls: true;
  /** The server's `MONGODB-OIDC`. */
  readonly mechanism: "oidc";
  createSource(
    resolved: Readonly<Record<string, string | undefined>>,
    context: DatabaseAuthContext,
  ): DatabaseAuthSource;
}

export type MongoIamOptions =
  | { readonly kind: "aws-iam"; readonly region: TextSetting; readonly auth?: AwsAuth }
  | { readonly kind: "oidc"; readonly tokenProvider: DatabaseTokenProvider };

function awsSourceOf(
  auth: AwsAuth,
  resolved: Readonly<Record<string, string | undefined>>,
  context: DatabaseAuthContext,
): MongoAwsSource {
  const { clock = systemClock } = context;
  const keys = new AwsCredentialSource({
    auth: resolvedAwsOf(auth, resolved),
    region: regionOf(resolved),
    environment: context.environment,
    fetch: context.fetch ?? globalThis.fetch,
    clock,
  });
  let last: { readonly accessKeyId: string; readonly endsAt: number | undefined } | undefined;
  const credentials = () =>
    authenticated("mongo-iam", async () => {
      const held = await keys.credentials();
      last = { accessKeyId: held.accessKeyId, endsAt: held.expiresAt };
      return {
        accessKeyId: held.accessKeyId,
        secretAccessKey: held.secretAccessKey,
        sessionToken: held.sessionToken,
      };
    });
  const remainingMs = (): number | undefined =>
    last?.endsAt === undefined ? undefined : Math.max(0, last.endsAt - clock.now().getTime());
  return {
    credentials,
    warm: credentials,
    rejected: (accessKeyId) => {
      keys.rejected(accessKeyId);
      if (last?.accessKeyId === accessKeyId) last = undefined;
    },
    remainingMs,
    nextRefreshInMs: () => (last === undefined ? undefined : keys.nextRenewalInMs()),
  };
}

export function MongoIamAuth(options: Extract<MongoIamOptions, { kind: "aws-iam" }>): MongoAwsAuth;
export function MongoIamAuth(options: Extract<MongoIamOptions, { kind: "oidc" }>): MongoOidcAuth;
export function MongoIamAuth(options: MongoIamOptions): MongoAwsAuth | MongoOidcAuth {
  if (options.kind === "oidc") {
    const { tokenProvider } = options;
    const oidc: MongoOidcAuth = {
      kind: "mongo-iam",
      mechanism: "oidc",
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
    mechanism: "aws-iam",
    describes: `mongo-iam aws (${settings.label})`,
    requiresTls: true,
    parameters: Object.freeze({ region: options.region, ...prefixed("aws.", settings.parameters) }),
    secrets: Object.freeze(prefixed("aws.", settings.secrets)),
    createSource: (resolved, context) => awsSourceOf(auth, resolved, context),
  };
  return Object.freeze(aws);
}
