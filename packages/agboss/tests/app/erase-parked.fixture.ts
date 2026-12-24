import { expect } from "vitest";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { ExecutionStatus } from "../../src/app/types.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { execute } from "../helpers/flow.js";
import { ParkedOrderStart } from "./fixtures/erase-parked.workflow.js";
import { frozenRuns, gates, letAllGo } from "./fixtures/fenced-effect.workflow.js";

export const ANN = { ownerId: "ann" } as const;

/** An order of Ann's that was paid for and parked before it shipped: at rest, the refund open. */
export async function parked(app: TestApp, order: string): Promise<string> {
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

/** The test's first and last instance (the same one when it runs one), every instance ready. */
export async function ends(apps: readonly TestApp[]): Promise<readonly [TestApp, TestApp]> {
  for (const app of apps) await app.ready();
  const [first] = apps;
  const last = apps.at(-1);
  if (first === undefined || last === undefined) throw new Error("the test runs no instance");
  return [first, last];
}
