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
    "#1852: %s during the payment returning normally, unpaused: finished, every step ran once, nothing undone",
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
      expect(tree.ran).toEqual(["first", "pay"]);
      expect(tree.errors).toEqual([]);

      expect(await settledIn(clock, first.unpause(THREAD))).toMatchObject({
        status: ExecutionStatus.Finished,
      });
      expect(tree.ran).toEqual(["first", "pay", "last", "received"]);
      expect(tree.errors).toEqual([]);
    },
  );

  test("Immediate during the payment ended by its abort signal, unpaused: nothing stored, payment runs again", async ({
    apps,
    clock,
  }) => {
    const [first, second] = await bothReady(apps);
    tree.during.set("pay", (signal) => {
      tree.during.delete("pay");
      return new Promise<never>((_resolve, reject) => {
        const stop = (): void => {
          reject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason)));
        };
        if (signal.aborted) stop();
        else signal.addEventListener("abort", stop, { once: true });
      });
    });
    const call = execute(first, RemoteStart, { note: "go" }, { threadId: THREAD });
    call.catch(() => undefined);
    await until(() => tree.ran.includes("pay"), "the child pays");

    await second.pause(THREAD, { mode: InterruptMode.Immediate });
    await clock.advance(seconds(20));
    await settle();

    expect(await settledIn(clock, call)).toMatchObject({
      status: ExecutionStatus.Paused,
      isExternallyPaused: true,
    });
    expect(tree.ran).toEqual(["first", "pay"]);
    expect(tree.errors).toEqual([]);

    expect(await settledIn(clock, first.unpause(THREAD))).toMatchObject({
      status: ExecutionStatus.Finished,
    });
    expect(tree.ran).toEqual(["first", "pay", "pay", "last", "received"]);
    expect(tree.errors).toEqual([]);
  });

  test("#1859: AfterStep with two steps of the child left: the call rests once the step in flight ended, the others wait for the unpause", async ({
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
    expect(tree.ran).toEqual(["first"]);

    expect(await settledIn(clock, first.unpause(THREAD))).toMatchObject({
      status: ExecutionStatus.Finished,
    });
    expect(tree.ran).toEqual(["first", "pay", "last", "received"]);
    expect(tree.errors).toEqual([]);
  });
});
