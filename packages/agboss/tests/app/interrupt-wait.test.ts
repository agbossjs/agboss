/**
 * #1341b: the run, its lease and the undo wait for an interrupted step's `onInterrupted` cleanups,
 * up to `executionLimits.shutdownTimeout`.
 */
import { EventEmitter, once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { beforeEach, describe, expect, vi } from "vitest";
import { ExecutionLeaseRepository } from "../../src/index.js";
import { ExecutionStatus } from "../../src/app/types.js";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { callTool, replyWith, testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import { UndoDesk } from "../flow/runtime/fixtures/undo.workflow.js";
import { Gate, GateAgent, GateApplication, GateStart, stopSeen } from "./fixtures/stop.workflow.js";
import {
  resetWait,
  SlowAgent,
  SlowDto,
  SlowTool,
  TimedStart,
  ToolStart,
  WaitApplication,
  WaitStart,
  waitSeen,
} from "./fixtures/interrupt-wait.workflow.js";

const test = testWith(WaitApplication);
const pair = testWith(WaitApplication, { instances: 2 });
const tool = testWith(GateApplication);

const THREAD = "t-wait";
/** Longer than any test: only an abort ends such a wait. */
const hour = 3_600_000;
const REQUEST = { guest: "ada" };

beforeEach(() => {
  resetWait();
  stopSeen.cleanups.length = 0;
  stopSeen.cleanupErrors.length = 0;
  delete stopSeen.cleanupHeld;
});

/** Real time for whatever would go on without waiting to do so. */
const pause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 300));

/** Whether `call` settled, and the lease's releases so far. */
function watched(app: TestApp, call: Promise<unknown>) {
  const leases = app.resolve(ExecutionLeaseRepository);
  const release = vi.spyOn(leases, "release");
  const retire = vi.spyOn(leases, "retire");
  const seen = {
    isSettled: false,
    releases: () => release.mock.calls.length + retire.mock.calls.length,
  };
  void call.then(
    () => {
      seen.isSettled = true;
    },
    () => {
      seen.isSettled = true;
    },
  );
  return seen;
}

async function running(app: TestApp, start: typeof WaitStart = WaitStart) {
  await app.ready();
  const call = execute(app, start, REQUEST, { threadId: THREAD });
  call.catch(() => undefined);
  const seen = watched(app, call);
  await Promise.race([
    until(() => waitSeen.log.includes("step:begun"), "the slow step"),
    call.then((output) => {
      throw new Error(`ended before the slow step: ${JSON.stringify(output)}`);
    }),
  ]);
  return { call, seen };
}

const begun = (): Promise<void> =>
  until(() => waitSeen.log.some((line) => line.startsWith("cleanup:begun")), "the cleanup");

/** The reservation's desk: each undo is a line of the log. */
function loggedDesk(desk: {
  reserve: { mockResolvedValue: (seat: string) => unknown };
  release: { mockImplementation: (run: () => Promise<void>) => unknown };
}) {
  desk.reserve.mockResolvedValue("seat-1");
  desk.release.mockImplementation(() => {
    waitSeen.log.push("undo");
    return Promise.resolve();
  });
}

type Interrupt = (app: TestApp, clock: VirtualClock) => Promise<unknown>;

const CASES: readonly (readonly [string, Interrupt, ExecutionStatus])[] = [
  ["cancel", (app) => app.cancel(THREAD), ExecutionStatus.Cancelled],
  [
    "stop(Immediate)",
    (app) => app.stop(THREAD, { mode: InterruptMode.Immediate }),
    ExecutionStatus.Stopped,
  ],
  [
    "pause(Immediate)",
    (app) => app.pause(THREAD, { mode: InterruptMode.Immediate }),
    ExecutionStatus.Paused,
  ],
];

describe("#1341b: an action's cleanup holds the run", () => {
  for (const [name, interrupt, status] of CASES) {
    test(`${name}: no result, no release and no undo until the cleanup ended`, async ({
      app,
      clock,
      mockService,
    }) => {
      loggedDesk(mockService(UndoDesk));
      const { call, seen } = await running(app);
      await interrupt(app, clock);
      await begun();
      await pause();
      const during = { settled: seen.isSettled, releases: seen.releases(), log: [...waitSeen.log] };
      waitSeen.let();
      const output = await call;
      expect(during).toMatchObject({ settled: false, releases: 0 });
      expect(during.log).not.toContain("undo");
      expect(output.status).toBe(status);
      expect(waitSeen.log).toContain("cleanup:done");
      expect(waitSeen.errors).toEqual([]);
    });

    test(`${name}: a cleanup that hangs holds it to the bound and no longer`, async ({
      app,
      clock,
      mockService,
    }) => {
      loggedDesk(mockService(UndoDesk));
      const { call, seen } = await running(app);
      await interrupt(app, clock);
      await begun();
      await clock.advance(seconds(3));
      await pause();
      const early = seen.isSettled;
      await clock.advance(seconds(3));
      const output = await call;
      expect(early).toBe(false);
      expect(output.status).toBe(status);
      expect(waitSeen.errors).toHaveLength(1);
    });
  }

  test("cancel twice: the second changes nothing", async ({ app, mockService }) => {
    loggedDesk(mockService(UndoDesk));
    const { call } = await running(app);
    await app.cancel(THREAD);
    await begun();
    await app.cancel(THREAD);
    await pause();
    waitSeen.let();
    await expect(call).resolves.toMatchObject({ status: ExecutionStatus.Cancelled });
    expect(waitSeen.log.filter((line) => line.startsWith("cleanup:begun"))).toHaveLength(1);
    expect(waitSeen.log.filter((line) => line === "undo")).toHaveLength(1);
  });

  test("a step timeout: no result and no undo until the cleanup ended", async ({
    app,
    clock,
    mockService,
  }) => {
    loggedDesk(mockService(UndoDesk));
    const { call, seen } = await running(app, TimedStart);
    await clock.advance(seconds(3));
    await begun();
    await pause();
    const during = { settled: seen.isSettled, releases: seen.releases(), log: [...waitSeen.log] };
    waitSeen.let();
    await call.catch(() => undefined);
    expect(during).toMatchObject({ settled: false, releases: 0 });
    expect(during.log).not.toContain("undo");
  });
});

describe("#1341b: a tool call's cleanup holds the run", () => {
  test("a tool timeout: the cleanup runs, told so, and the run waits for it", async ({
    app,
    clock,
    mockModel,
    mockService,
  }) => {
    loggedDesk(mockService(UndoDesk));
    mockModel(SlowAgent).thenReturn(
      callTool(SlowTool, { text: "a" }),
      replyWith(SlowDto, { text: "done" }),
    );
    const { call, seen } = await running(app, ToolStart);
    await clock.advance(seconds(3));
    await begun();
    await pause();
    const during = { settled: seen.isSettled, log: [...waitSeen.log] };
    waitSeen.let();
    await call;
    expect(during.settled).toBe(false);
    expect(during.log).toContain("cleanup:begun:timed-out");
  });

  const interrupts = CASES;
  for (const [name, interrupt, status] of interrupts) {
    tool(
      `${name}: no result and no release until the cleanup ended`,
      async ({ app, clock, mockModel }) => {
        await app.ready();
        mockModel(GateAgent).thenReturn(callTool(Gate, { text: "a" }));
        let open = (): void => undefined;
        stopSeen.cleanupHeld = new Promise<void>((resolve) => {
          open = () => {
            resolve();
          };
        });
        const started = new Promise<string>((resolve) => {
          stopSeen.started = resolve;
        });
        const call = execute(app, GateStart, { text: "go" }, { threadId: THREAD });
        call.catch(() => undefined);
        const seen = watched(app, call);
        await started;
        await interrupt(app, clock);
        await pause();
        const during = { settled: seen.isSettled, releases: seen.releases() };
        open();
        const output = await call;
        expect(during).toEqual({ settled: false, releases: 0 });
        expect(output.status).toBe(status);
        expect(stopSeen.cleanups.map((line) => line.split(":")[0])).toEqual([
          "third",
          "second",
          "first",
        ]);
      },
    );
  }
});

async function both(apps: readonly TestApp[]): Promise<readonly [TestApp, TestApp]> {
  const [first, second] = apps;
  if (first === undefined || second === undefined) throw new Error("the test runs two instances");
  await first.ready();
  await second.ready();
  return [first, second];
}

describe("#1341b: across instances", () => {
  pair(
    "a cancel written by another instance, seen at a renewal, waits too",
    async ({ apps, clock, mockService }) => {
      loggedDesk(mockService(UndoDesk));
      const [first, second] = await both(apps);
      const { call, seen } = await running(first);
      await second.cancel(THREAD);
      await clock.advance(seconds(10));
      await begun();
      await pause();
      const during = { settled: seen.isSettled, releases: seen.releases(), log: [...waitSeen.log] };
      waitSeen.let();
      const output = await call;
      expect(during).toMatchObject({ settled: false, releases: 0 });
      expect(during.log).not.toContain("undo");
      expect(output.status).toBe(ExecutionStatus.Cancelled);
    },
  );
});

/** The ways a step answers its abort: what it throws does not say why it was interrupted. */
const ANSWERS: readonly (readonly [string, (signal: AbortSignal) => Promise<unknown>])[] = [
  [
    "the abort's own reason",
    (signal) =>
      sleep(hour, undefined, { signal }).catch(() => {
        throw signal.reason as Error;
      }),
  ],
  ["timers/promises' AbortError", (signal) => sleep(hour, undefined, { signal })],
  ["events.once's AbortError", (signal) => once(new EventEmitter(), "never", { signal })],
  [
    "a TimeoutError of its own",
    (signal) =>
      sleep(hour, undefined, { signal }).catch(() => {
        throw Object.assign(new Error("a client gave up"), { name: "TimeoutError" });
      }),
  ],
];

const REASONS = ["cancelled", "stopped", "paused"] as const;

describe("#1341b: a step that answers its abort with an error", () => {
  for (const [index, [name, interrupt, status]] of CASES.entries()) {
    for (const [answer, how] of ANSWERS) {
      test(`${name}, ${answer}: the cleanup runs, told why`, async ({
        app,
        clock,
        mockService,
      }) => {
        loggedDesk(mockService(UndoDesk));
        waitSeen.answer = how;
        waitSeen.let();
        const { call } = await running(app);
        await interrupt(app, clock);
        const output = await call;
        expect(output.status).toBe(status);
        expect(waitSeen.log).toContain(`cleanup:begun:${String(REASONS[index])}`);
      });
    }
  }
});
