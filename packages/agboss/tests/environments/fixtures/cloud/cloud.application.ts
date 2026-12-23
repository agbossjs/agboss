import { Application } from "../../../../src/application/application.js";
import { Injectable } from "../../../../src/components/decorators.js";
import type { SecretSourceProvider } from "../../../../src/environments/secret-runtime.js";
import {
  configureSecrets,
  DatabaseStorage,
  defineEnv,
  secret,
  SqliteDriver,
  type InferEnv,
} from "../../../../src/index.js";
import { hours, seconds, type Milliseconds } from "../../../../src/units/index.js";
import { Clock } from "../../../../src/infrastructure/clock.js";
import { VirtualClock } from "../../../../src/testing/clock.js";
import type { SecretDriver } from "../../../../src/cloud/secret-driver.js";
import { TEST_BUDGETS } from "../../../flow/fixtures/budgets.js";
import { BookOrderWorkflow } from "../../../app/fixtures/rotation/rotation.application.js";

/** A secret store the test controls: what it holds, and how often it was asked. */
/** The fetch a store was made with: what a test of the seam reads. */
export const seen: { fetch: typeof fetch | undefined } = { fetch: undefined };

export const store = {
  held: { "prod/api-key": "v1" } as Record<string, string>,
  asked: 0,
  /** The ids it was asked for, in order. */
  ids: [] as string[],
  isDown: false,
};

const provider: SecretSourceProvider = {
  kind: "fake",
  describes: "fake store",
  resolve: (target) => {
    store.asked += 1;
    store.ids.push(target.secretId);
    const value = store.held[target.secretId];
    return store.isDown || value === undefined
      ? Promise.reject(new Error("down"))
      : Promise.resolve({ value });
  },
};

const driver: SecretDriver = {
  kind: "vault",
  describes: "fake driver",
  refreshInterval: seconds(5),
  parameters: {},
  secrets: {},
  create: (_resolved, context) => {
    seen.fetch = context.fetch;
    return provider;
  },
};

export const cloudEnv = defineEnv({ apiKey: secret("CLOUD_APP_KEY") });

/** What reads the secret: a service that keeps the `Secret`, never its text. */
@Injectable({ deps: [cloudEnv], effect: "pure" })
export class KeyHolder {
  readonly key;
  constructor(values: InferEnv<typeof cloudEnv>) {
    this.key = values.apiKey;
  }
}

@DatabaseStorage({
  name: "cloud-secrets-storage",
  driver: SqliteDriver.inMemory(),
  auditLogTtl: hours(24),
  ledgerEntriesTtl: hours(24),
  idempotencySecret: secret("AGBOSS_IDEMPOTENCY_SECRET"),
})
class CloudSecretsStorage {}

@Application({
  name: "cloud-secrets-application",
  version: "1.0.0",
  workflows: [BookOrderWorkflow],
  providers: [KeyHolder],
  storage: CloudSecretsStorage,
  budgets: TEST_BUDGETS,
  secrets: [configureSecrets(cloudEnv, driver, { apiKey: "prod/api-key" })],
})
export class CloudSecretsApplication {}

/** The application's own clock (`@Application({ providers })`): a test moves it, never the system's. */
export const ownClock = new VirtualClock();

/** How many times the application's own Clock was made and destroyed. */
export const clockLife = { made: 0, destroyed: 0 };

@Injectable({ effect: "pure" })
export class OwnClock extends Clock {
  constructor() {
    super();
    clockLife.made += 1;
  }

  onDestroy(): void {
    clockLife.destroyed += 1;
  }

  now(): Date {
    return ownClock.now();
  }
  sleep(delay: Milliseconds, signal?: AbortSignal): Promise<void> {
    return ownClock.sleep(delay, signal);
  }
  override monotonicNow(): number {
    return ownClock.monotonicNow();
  }
}

@Application({
  name: "cloud-secrets-own-clock-application",
  version: "1.0.0",
  workflows: [BookOrderWorkflow],
  providers: [KeyHolder, OwnClock],
  storage: CloudSecretsStorage,
  budgets: TEST_BUDGETS,
  secrets: [configureSecrets(cloudEnv, driver, { apiKey: "prod/api-key" })],
})
export class OwnClockApplication {}

/** The storage's key and a provider's, both an explicit version of a store of one's own asked every few seconds. */
export const sealingEnv = defineEnv({ idempotency: secret("AGBOSS_IDEMPOTENCY_SECRET") });

@DatabaseStorage({
  name: "cloud-sealing-storage",
  driver: SqliteDriver.inMemory(),
  auditLogTtl: hours(24),
  ledgerEntriesTtl: hours(24),
  idempotencySecret: sealingEnv.idempotency,
})
class SealingStorage {}

@Application({
  name: "cloud-sealing-secrets-application",
  version: "1.0.0",
  workflows: [BookOrderWorkflow],
  providers: [KeyHolder],
  storage: SealingStorage,
  budgets: TEST_BUDGETS,
  secrets: [
    configureSecrets(
      sealingEnv,
      provider,
      { idempotency: { secretId: "prod/idempotency", version: "2026-12-01" } },
      { refreshInterval: seconds(5) },
    ),
    configureSecrets(
      cloudEnv,
      provider,
      { apiKey: { secretId: "prod/api-key", version: "2026-12-01" } },
      { refreshInterval: seconds(5) },
    ),
  ],
})
export class SealingSecretsApplication {}
