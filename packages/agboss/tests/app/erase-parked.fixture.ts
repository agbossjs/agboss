import { expect } from "vitest";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { ExecutionStatus } from "../../src/app/types.js";
import type { AnyTenantApp } from "../../src/app/types.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { execute } from "../helpers/flow.js";
import { ParkedOrderStart, ReviewedOrderStart } from "./fixtures/erase-parked.workflow.js";
import { frozenRuns, gates, letAllGo } from "./fixtures/fenced-effect.workflow.js";

export const ANN = { ownerId: "ann" } as const;

/** An order of Ann's that was paid for and parked before it shipped: at rest, the refund open. */
export async function parked(
  app: Pick<TestApp, "execute" | "pause">,
  order: string,
): Promise<string> {
  gates.before = 1;
  const frozen = gates.frozen.length;
  const call = execute(app, ParkedOrderStart, { text: order }, { threadId: `t-${order}`, ...ANN });
  call.catch(() => undefined);
  await frozenRuns(frozen + 1);
  await app.pause(`t-${order}`, { mode: InterruptMode.Immediate, ...ANN });
  letAllGo();
  const rested = await call;
  expect(rested).toMatchObject({ status: ExecutionStatus.Paused, isExternallyPaused: true });
  return rested.executionId;
}

/** An order of Ann's that was paid for and waits for a person's answer, the refund open. */
export async function awaiting(app: Pick<TestApp, "execute">, order: string): Promise<string> {
  const paused = await execute(
    app,
    ReviewedOrderStart,
    { text: order },
    { threadId: `t-${order}`, ...ANN },
  );
  expect(paused).toMatchObject({ status: ExecutionStatus.Paused });
  return paused.executionId;
}

/** An instance on the test's SQLite file and the real clock, closed by the test. */
export const started = (application: new () => object): Promise<AnyTenantApp> =>
  createTestAppWith(application, {
    processEnv: {
      ...process.env,
      AGBOSS_SQLITE_TEST_IDEMPOTENCY: "paused-tree-test-idempotency-secret-0123456789",
    },
    handleSignals: false,
  });

/** The test's first and last instance (the same one when it runs one), every instance ready. */
export async function ends(apps: readonly TestApp[]): Promise<readonly [TestApp, TestApp]> {
  for (const app of apps) await app.ready();
  const [first] = apps;
  const last = apps.at(-1);
  if (first === undefined || last === undefined) throw new Error("the test runs no instance");
  return [first, last];
}
