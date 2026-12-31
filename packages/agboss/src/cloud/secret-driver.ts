import type { EnvRef, OptionalSecretRef, SecretRef } from "../environments/env-ref.js";
import type { Clock } from "../infrastructure/clock.js";
import type { SecretSourceProvider } from "../environments/secret-runtime.js";
import type { TextSetting } from "../models/model-driver.js";
import { minutes, type Milliseconds, type Ttl } from "../units/index.js";

/**
 * A cloud secret store as the application declares it (#1619): a frozen descriptor — no network, no crypto, nothing
 * loaded — until the application starts, resolves its settings and asks for the store (`create`).
 */

/**
 * How often a store is asked again: a duration, `Ttl.Forever` (never), or an `env.duration(…)` / `env.ttl(…)` read once when the
 * application starts.
 */
export type RefreshInterval =
  Milliseconds | Ttl.Forever | EnvRef<Milliseconds> | EnvRef<Milliseconds | Ttl.Forever>;

/** What a store is made with. */
export interface SecretDriverContext {
  readonly clock: Clock;
  /** The raw `fetch` of the store's requests; never a model's. */
  readonly fetch: typeof fetch;
  /** The process's variables, which the AWS credential chain reads and nothing else does. */
  readonly environment: NodeJS.ProcessEnv;
  /** Aborted when the application closes: a login or a credential request in flight stops. */
  readonly signal?: AbortSignal | undefined;
  /** Reads a token file (`token-file.ts` by default). */
  readonly readFile?: ((path: string, setting: string) => Promise<string>) | undefined;
}

export interface SecretDriver {
  readonly kind: "aws-secrets-manager" | "gcp-secret-manager" | "vault";
  /** What `agboss describe` says; never a value. */
  readonly describes: string;
  /** What `agboss describe` says of one secret, `id` or `id#jsonKey`, where its place is more than the store's name and the id (Vault's engine mount). */
  describesSecret?(id: string): string;
  /** How often the store is asked again (a lease's own ttl may ask sooner); `Ttl.Forever` asks once, at start, and pins nothing. */
  readonly refreshInterval: RefreshInterval;
  /** The settings the application reads from the process when it starts, passed back resolved to `create`. */
  readonly parameters: Readonly<Record<string, TextSetting>>;
  readonly secrets: Readonly<Record<string, SecretRef | OptionalSecretRef>>;
  /**
   * Which store it is, by the settings that say where (a region, a project, an address and a mount) and none that say who logs
   * in: two drivers of one place hold the same secrets. All of `parameters` when it does not say.
   */
  readonly place?: Readonly<Record<string, TextSetting>>;
  /** The JSON key a binding that names none reads (Vault's `value`). */
  readonly defaultJsonKey?: string;
  /**
   * Whether `version` names content that never changes (a numeric Google or Vault KV v2 version). A store that has none — an
   * AWS version stage, `latest`, KV v1 — pins by nothing but an exact id (`supportsVersionId`).
   */
  isImmutableVersion?(version: string): boolean;
  /** The store takes an exact `versionId` (AWS `VersionId`): the one pin that never moves. */
  readonly supportsVersionId?: boolean;
  create(
    resolved: Readonly<Record<string, string | undefined>>,
    context: SecretDriverContext,
  ): SecretSourceProvider;
}

/** How often a store is asked again when its descriptor says nothing: a documented default, overridable. */
export const DEFAULT_REFRESH_INTERVAL: Milliseconds = minutes(15);
