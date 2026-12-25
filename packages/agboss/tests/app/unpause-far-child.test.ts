/**
 * #1341c — `app.pause` of a tree whose `ChildPlacement.AnyWorker` child another instance runs, then `app.unpause`: the
 * child goes on from its own checkpoint, its payment made once (`AfterStep`), nothing undone or told as failed.
 */
import { beforeEach, describe, expect } from "vitest";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { ExecutionStatus } from "../../src/index.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import { settle } from "./fixtures/fence-takeover.js";
import {
  FarPausedTreeApplication,
  RemoteStart,
  resetTree,
  tree,
} from "./fixtures/paused-tree.workflow.js";

const test = testWith(FarPausedTreeApplication, { instances: 2 });
const THREAD = "t-unpause-far-child";

beforeEach(resetTree);

/** Both instances, the second ready first: its worker claims what the first queues. */
async function bothReady(apps: readonly TestApp[]): Promise<readonly [TestApp, TestApp]> {
  const [first, second] = apps;
  if (first === undefined || second === undefined) throw new Error("the test runs two instances");
  await second.ready();
  await first.ready();
  return [first, second];
}

/** Advances the clock by 10 s at a time until `call` settled, at most `steps` times. */
async function settledIn(
  clock: VirtualClock,
  call: Promise<unknown>,
  steps = 12,
): Promise<unknown> {
  const seen = { isSettled: false };
  const done = (): void => {
    seen.isSettled = true;
  };
  call.then(done, done);
  for (let step = 0; step < steps && !seen.isSettled; step += 1) {
    await clock.advance(seconds(10));
    await settle();
  }
  if (!seen.isSettled) throw new Error(`not settled; ran ${tree.ran.join()}`);
  return call;
}

describe("#1341c: a pause of a tree whose child runs on another instance", () => {
  test.for([InterruptMode.AfterStep, InterruptMode.Immediate])(
    "%s during the payment, unpaused: finished, nothing undone",
    async (mode, { apps, clock }) => {
      const [first, second] = await bothReady(apps);
      let open = (): void => undefined;
      const opened = new Promise<void>((resolve) => {
        open = resolve;
      });
      tree.during.set("pay", () => {
        tree.during.delete("pay");
        return opened;
      });
      const call = execute(first, RemoteStart, { note: "go" }, { threadId: THREAD });
      call.catch(() => undefined);
      await until(() => tree.ran.includes("pay"), "the child pays");

      await second.pause(THREAD, { mode });
      await clock.advance(seconds(20));
      await settle();
      open();

      expect(await settledIn(clock, call)).toMatchObject({
        status: ExecutionStatus.Paused,
        isExternallyPaused: true,
      });
      // a worker may take the parked child up again before its parent's step ends (`AfterStep`): only
      // the payment is pinned here
      expect(tree.ran.slice(0, 2)).toEqual(["first", "pay"]);
      expect(tree.ran).not.toContain("received");
      expect(tree.errors).toEqual([]);

      expect(await settledIn(clock, first.unpause(THREAD))).toMatchObject({
        status: ExecutionStatus.Finished,
      });
      const again = mode === InterruptMode.Immediate ? ["pay"] : [];
      expect(tree.ran).toEqual(["first", "pay", ...again, "last", "received"]);
      expect(tree.errors).toEqual([]);
    },
  );

  test("AfterStep with two steps of the child left: the call comes to rest, and each step ran once", async ({
    apps,
    clock,
  }) => {
    const [first, second] = await bothReady(apps);
    let open = (): void => undefined;
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    tree.during.set("first", () => opened);
    const call = execute(first, RemoteStart, { note: "go" }, { threadId: THREAD });
    call.catch(() => undefined);
    await until(() => tree.ran.includes("first"), "the child's first step");

    await second.pause(THREAD, { mode: InterruptMode.AfterStep });
    await clock.advance(seconds(20));
    await settle();
    open();

    expect(await settledIn(clock, call)).toMatchObject({
      status: ExecutionStatus.Paused,
      isExternallyPaused: true,
    });
    expect(tree.ran).toEqual(["first", "pay", "last"]);

    expect(await settledIn(clock, first.unpause(THREAD))).toMatchObject({
      status: ExecutionStatus.Finished,
    });
    expect(tree.ran).toEqual(["first", "pay", "last", "received"]);
    expect(tree.errors).toEqual([]);
  });
});
