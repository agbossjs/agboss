import type { OptionalSecretRef, SecretRef } from "../environments/env-ref.js";
import type { Clock } from "../infrastructure/clock.js";
import type { SecretSourceProvider } from "../environments/secret-runtime.js";
import type { TextSetting } from "../models/model-driver.js";
import { minutes, type Milliseconds, type Ttl } from "../units/index.js";

/**
 * A cloud secret store as the application declares it (#1619): a frozen descriptor — no network, no crypto, nothing
 * loaded — until the application starts, resolves its settings and asks for the store (`create`).
 */

/** What a store is made with. */
export interface SecretDriverContext {
  readonly clock: Clock;
  /** The raw `fetch` of the store's requests; never a model's. */
  readonly fetch: typeof fetch;
  /** The process's variables, which the AWS credential chain reads and nothing else does. */
  readonly environment: NodeJS.ProcessEnv;
  /** Reads a token file (`token-file.ts` by default). */
  readonly readFile?: ((path: string, setting: string) => Promise<string>) | undefined;
}

export interface SecretDriver {
  readonly kind: "aws-secrets-manager" | "gcp-secret-manager" | "vault";
  /** What `agboss describe` says; never a value. */
  readonly describes: string;
  /** How often the store is asked again (a lease's own ttl may ask sooner); `Ttl.Forever` never. */
  readonly refreshInterval: Milliseconds | Ttl.Forever;
  /** The settings the application reads from the process when it starts, passed back resolved to `create`. */
  readonly parameters: Readonly<Record<string, TextSetting>>;
  readonly secrets: Readonly<Record<string, SecretRef | OptionalSecretRef>>;
  create(
    resolved: Readonly<Record<string, string | undefined>>,
    context: SecretDriverContext,
  ): SecretSourceProvider;
}

/** How often a store is asked again when its descriptor says nothing: a documented default, overridable. */
export const DEFAULT_REFRESH_INTERVAL: Milliseconds = minutes(15);
