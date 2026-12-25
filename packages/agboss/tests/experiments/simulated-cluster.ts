/** Instances of the mirrored application over one database, one ledger file, one clock and one provider (#1665). */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";
import type { ExecutionRole } from "../../src/app/execution-role.js";
import { applicationOf } from "../../src/application/assemble.js";
import { buildApplication, type BuiltApplication } from "../../src/application/create-app.js";
import { TEST_IDEMPOTENCY_KEYS } from "../../src/application/idempotency-key.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import type { Clock } from "../../src/infrastructure/clock.js";
import { InMemoryRateLimitRepository } from "../../src/infrastructure/rate-limit.repository.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import type { ProviderFetch } from "../../src/models/resilient-fetch.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { completion } from "../models/stub.js";
import {
  LedgeredMirroredApplication,
  MirroredStart,
} from "./fixtures/shadow-app/shadow.application.js";

/** The model of the variant `one`. */
export const VARIANT_MODEL = "mirrored/shadow-one";
const LISTED = ["mirrored/live", VARIANT_MODEL, "mirrored/shadow-two", "mirrored/shadow-three"];

const open: BuiltApplication[] = [];
export const closeAll = async (): Promise<void> => {
  await Promise.all(open.splice(0).map(({ app }) => app.close()));
};
/** The slots an instance that is gone holds, or one that only looks. */
export const slotsOf = (
  instanceId: string,
  clock: Clock,
  database: InMemoryDatabase,
): InMemoryRateLimitRepository =>
  new InMemoryRateLimitRepository(
    clock,
    applicationContextOf({
      name: "test-application",
      version: "1.0.0",
      ...{ instanceId, startedAt: clock.now() },
    }),
    database,
  );

/** What a test does with the instances. */
export interface Cluster {
  readonly start: (instanceId: string, role?: ExecutionRole) => Promise<BuiltApplication["app"]>;
  readonly ask: (app: BuiltApplication["app"], shadows?: number) => Promise<void>;
  readonly database: InMemoryDatabase;
  readonly clock: VirtualClock;
  /** How many calls the variant's model was asked. */
  readonly variantCalls: () => number;
}

/** The provider lists what it was asked. */
export function cluster(): Cluster {
  const ledger = join(mkdtempSync(join(tmpdir(), "agboss-spend-cap-")), "ledger.sqlite");
  const [database, clock, asked] = [new InMemoryDatabase(), new VirtualClock(), [] as string[]];
  const providerFetch: ProviderFetch = (_input, init) => {
    const { model } = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
      readonly model?: string;
    };
    if (model === undefined)
      return Promise.resolve(Response.json({ data: LISTED.map((id) => ({ id })) }));
    asked.push(model);
    return Promise.resolve(Response.json(completion("done").body));
  };
  const start = async (instanceId: string, role?: ExecutionRole) => {
    const instance = await buildApplication(
      await applicationOf(LedgeredMirroredApplication, {}),
      {
        ...{ processEnv: { AGBOSS_SQLITE_TEST_PATH: ledger }, providerFetch },
        ...(role === undefined ? {} : { role }),
      },
      {
        instanceId,
        database,
        clock,
        quiet: true,
        idempotencyTestKeys: TEST_IDEMPOTENCY_KEYS,
      },
    );
    open.push(instance);
    return instance.app;
  };
  /** A live root of its own tenant, so that no live budget ends; waits until it and its `shadows` are over. */
  const ask = async (app: BuiltApplication["app"], shadows = 1): Promise<void> => {
    const before = database.rootQueue.size;
    const tenant = { tenantId: `tenant-${String(before)}` };
    await app.enqueue(MirroredStart, { text: "hi" } as never, { tenant });
    await expect
      .poll(
        () => [...database.rootQueue.values()].filter((row) => row.endedAt !== undefined).length,
      )
      .toBe(before + 1 + shadows);
  };
  return {
    start,
    ask,
    database,
    clock,
    variantCalls: () => asked.filter((model) => model === VARIANT_MODEL).length,
  };
}
