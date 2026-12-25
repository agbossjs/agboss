import { StoreError } from "../core/error-families/store-errors.js";
import type { OptionalSecretRef, SecretRef } from "../environments/env-ref.js";
import type { Clock } from "../infrastructure/clock.js";
import type { TextSetting } from "../models/model-driver.js";
import type { MongoAwsAuth, MongoOidcAuth } from "./db-mongo-auth.js";

/**
 * What a database driver asks of a cloud login (#1619): a short-lived token it puts where the password goes.
 * `createSource` makes the one source of a connection pool; every connect (a pool checkout, a `LISTEN` reconnect,
 * a migration) asks it for the token of the moment, so no pool is rebuilt and no transaction is cut when a token
 * is renewed. A token is renewed five minutes before it ends, one exchange at a time; one the server refused is
 * dropped, and the next connect asks the cloud for another.
 */

/** What a source is made with: the driver's connection url, the process's variables, its clock and its transport. */
export interface DatabaseAuthContext {
  /** The driver's url: the defaults of a host, a port and a user come from it. Never quoted in an error. */
  readonly url: string;
  /** When a token ends is told by it; the system's when none is given: a migration opens a store with no application. */
  readonly clock?: Clock | undefined;
  /** The raw `fetch` of credential requests (default: the platform's); never a model's. */
  readonly fetch?: typeof fetch;
  /** The process's variables, which the AWS credential chain reads and nothing else does. */
  readonly environment: NodeJS.ProcessEnv;
}

export interface DatabaseAuthSource {
  /** A token with time left, renewed behind the caller near its end; one exchange for every caller at once. */
  token(): Promise<string>;
  /** The most recent token this source handed out, for a driver whose handshake is synchronous (`mysql2`); none once it has ended. */
  peekToken(): string | undefined;
  /** Makes sure a valid token is held before a checkout. */
  warm(): Promise<string>;
  /** The server refused `token` (`28P01`, `1045`, `WRONGPASS`): the next connect mints a new one. */
  rejected(token: string): void;
  /** How long the held token still lives, as the cloud gave it: what an OIDC callback reports and a pool's lifetime derives from; none while no token is held. */
  remainingMs(): number | undefined;
  /**
   * How long until the held token is worth renewing (a live re-AUTH timer): the end of the backoff while renewals fail; none while
   * no token is held.
   */
  nextRefreshInMs(): number | undefined;
}

/** A cloud login whose source gives a token (`token()`): every one but MongoDB's. */
export interface DatabaseTokenProvider {
  readonly kind: "rds-iam" | "cloud-sql-iam" | "redis-iam" | "custom";
  /** What `agboss describe` says; never a value. */
  readonly describes: string;
  readonly requiresTls: boolean;
  /** The settings the driver reads from the process when it starts, passed back resolved to `createSource`. */
  readonly parameters: Readonly<Record<string, TextSetting>>;
  readonly secrets: Readonly<Record<string, SecretRef | OptionalSecretRef>>;
  createSource(
    resolved: Readonly<Record<string, string | undefined>>,
    context: DatabaseAuthContext,
  ): DatabaseAuthSource;
}

/**
 * A cloud login of a database, told apart by its `kind`: `mongo-iam` has a `mechanism` too, whose source gives keys
 * (`credentials()`, `aws-iam`) or a token (`token()`, `oidc`).
 */
export type DatabaseAuthProvider = DatabaseTokenProvider | MongoAwsAuth | MongoOidcAuth;

/** What a source needs of the cache holding its token. */
export interface TokenCell {
  rejected(token: string): void;
  remainingMs(): number | undefined;
  nextRenewalInMs(): number | undefined;
}

/** The source of a token held in `cell`. */
export function databaseAuthSourceOf(
  provider: string,
  read: () => Promise<string>,
  cell: TokenCell,
): DatabaseAuthSource {
  let last: string | undefined;
  const token = async (): Promise<string> => {
    last = await authenticated(provider, read);
    return last;
  };
  return {
    token,
    warm: token,
    peekToken: () => (cell.remainingMs() === undefined ? undefined : last),
    rejected(rejectedToken) {
      cell.rejected(rejectedToken);
      if (last === rejectedToken) last = undefined;
    },
    remainingMs: () => cell.remainingMs(),
    nextRefreshInMs: () => cell.nextRenewalInMs(),
  };
}

/** `read`, whose failure is the login's: a `DatabaseAuthFailed` naming the provider, the failure its cause. */
export async function authenticated<T>(provider: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (cause) {
    throw new StoreError.DatabaseAuthFailed({ provider, cause });
  }
}
