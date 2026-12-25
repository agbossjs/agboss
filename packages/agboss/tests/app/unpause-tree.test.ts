/**
 * #1341c — `app.pause` of a tree whose child workflow or parallel branch is at work, then `app.unpause`: the tree goes on
 * from where it was and ends as an unpaused run would. A pause is no end of the child or of the branch: nothing is undone,
 * announced or recorded as failed. An `AfterStep` pause runs no step twice; an `Immediate` one runs again only the step it
 * interrupted. A cancel, a failure and a step's timeout met beside the pause stay what they are. The steps pause the tree
 * themselves, so no test waits for a time; the store is a SQLite file, so a restart keeps it.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { LeasedCheckpointSaver } from "../../src/app/leased-checkpointer.js";
import { ExecutionStatus } from "../../src/app/types.js";
import type { Class } from "../../src/components/injection.js";
import { ExecutionHistoryRepository, StepError } from "../../src/index.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import { execute } from "../helpers/flow.js";
import {
  GuardedStart,
  MiddleStart,
  NestedStart,
  ParallelStart,
  PausedTreeApplication,
  QueueStart,
  resetTree,
  RootStart,
  TimedStart,
  tree,
} from "./fixtures/paused-tree.workflow.js";

const THREAD = "t-unpause-tree";
const operator = { actor: { id: "operator" }, anyOwner: true } as const;
const NOTE = { note: "go" };
const ITEMS = [{ note: "one" }, { note: "two" }, { note: "three" }];

type TestedApp = Awaited<ReturnType<typeof createTestAppWith>>;

const directory = mkdtempSync(join(tmpdir(), "agboss-unpause-tree-"));
const running = new Set<TestedApp>();
let file = 0;

beforeEach(() => {
  resetTree();
  file += 1;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all([...running].map((app) => app.close()));
  running.clear();
});
afterAll(() => {
  rmSync(directory, { recursive: true, force: true });
});

/** The application on the test's own database file. */
async function started(): Promise<TestedApp> {
  const app = await createTestAppWith(PausedTreeApplication, {
    processEnv: {
      AGBOSS_SQLITE_TEST_PATH: join(directory, `${String(file)}.db`),
      AGBOSS_SQLITE_TEST_IDEMPOTENCY: "paused-tree-test-idempotency-secret-0123456789",
    },
    handleSignals: false,
  });
  running.add(app);
  return app;
}

async function stopped(app: TestedApp): Promise<void> {
  running.delete(app);
  await app.close();
}

/** A step waits at `opened` until the test, or another step, opens it. */
function gate(): { readonly opened: Promise<void>; readonly open: () => void } {
  let open = (): void => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

/** Once, while the step `name` runs. */
function during(name: string, act: (signal: AbortSignal) => Promise<unknown>): void {
  tree.during.set(name, (signal) => {
    tree.during.delete(name);
    return act(signal);
  });
}

const pausedBy = (app: TestedApp, mode: InterruptMode) => (): Promise<unknown> =>
  app.pause(THREAD, { mode, ...operator });

const abortedByPause =
  (app: TestedApp) =>
  async (signal: AbortSignal): Promise<never> => {
    const aborted = new Promise<never>((_resolve, reject) => {
      signal.addEventListener(
        "abort",
        () => {
          reject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason)));
        },
        { once: true },
      );
    });
    await app.pause(THREAD, { mode: InterruptMode.Immediate, ...operator });
    return aborted;
  };

const run = (app: TestedApp, start: Class, input: unknown = NOTE): Promise<unknown> =>
  execute(app, start, input, { threadId: THREAD });

/** Once, as LangGraph writes a step's failure: the step has failed, its run is not told yet. */
function atErrorWrite(act: () => Promise<unknown>): void {
  type PutWrites = (...args: Parameters<LeasedCheckpointSaver["putWrites"]>) => Promise<void>;
  const saver: { readonly prototype: { readonly putWrites: PutWrites } } = LeasedCheckpointSaver;
  const original = saver.prototype.putWrites;
  let isArmed = true;
  vi.spyOn(LeasedCheckpointSaver.prototype, "putWrites").mockImplementation(async function (
    this: LeasedCheckpointSaver,
    ...args: Parameters<PutWrites>
  ) {
    if (isArmed && args[1].some(([channel]) => channel === "__error__")) {
      isArmed = false;
      await act();
    }
    return original.apply(this, args);
  });
}

/** Parked by the operator: nothing undone, no child told as failed. */
function expectParked(output: unknown, ran: readonly string[]): void {
  expect(output).toMatchObject({ status: ExecutionStatus.Paused, isExternallyPaused: true });
  expect(tree.ran).toEqual(ran);
  expect(tree.errors).toEqual([]);
  expect(tree.ends).not.toContain("root-workflow");
}

/** What is kept of the tree: its status, what it cost, how its children ended. */
async function keptOf(app: TestedApp) {
  const [record] = await app
    .resolve(ExecutionHistoryRepository)
    .findAllByTenantIdAndThreadId("default", THREAD);
  return {
    status: record?.status,
    cost: record?.spend.totalUsd,
    children: record?.children.map((child) => child.status),
    undone: record?.compensations.map((undo) => undo.compensator.name),
  };
}

const trees: readonly (readonly [string, Class, unknown, readonly string[], number])[] = [
  ["a child", MiddleStart, NOTE, ["before", "first", "pay", "last", "after"], 1],
  ["a child of a child", RootStart, NOTE, ["before", "first", "pay", "last", "after", "end"], 1],
  ["a child in a branch", ParallelStart, NOTE, ["sibling", "first", "pay", "last", "joined"], 1],
  [
    "a launch in a child",
    NestedStart,
    NOTE,
    ["sibling", "first", "pay", "last", "joined", "outer"],
    1,
  ],
  ["one branch at a time", QueueStart, ITEMS, ["one", "two", "three", "both"], 0],
];
/** Every step of every tree but its last: a pause during the last finds nothing left to refuse. */
const cells = trees.flatMap(([name, start, input, steps, children]) =>
  steps.slice(0, -1).map((step, at) => ({ name, start, input, steps, children, step, at })),
);

describe("#1341c: a paused tree goes on after app.unpause", () => {
  it.each(cells)(
    "AfterStep during $step of $name: every step ran once",
    async ({ start, input, steps, children, step, at }) => {
      const app = await started();
      during(step, pausedBy(app, InterruptMode.AfterStep));

      expectParked(await run(app, start, input), steps.slice(0, at + 1));
      expect(await app.unpause(THREAD, operator)).toMatchObject({
        status: ExecutionStatus.Finished,
      });

      expect(tree.ran).toEqual(steps);
      expect(tree.errors).toEqual([]);
      const cost = steps.includes("pay") ? 1 : 0;
      expect(await keptOf(app)).toMatchObject({ status: "finished", cost, undone: [] });
      expect((await keptOf(app)).children).toHaveLength(children);
    },
  );

  it.each(cells)(
    "#1852: Immediate during $step of $name whose body returns normally: late write stored, every step ran once",
    async ({ start, input, steps, step, at }) => {
      const app = await started();
      during(step, pausedBy(app, InterruptMode.Immediate));

      expectParked(await run(app, start, input), steps.slice(0, at + 1));
      expect(await app.unpause(THREAD, operator)).toMatchObject({
        status: ExecutionStatus.Finished,
      });

      expect(tree.ran).toEqual(steps);
      expect(tree.errors).toEqual([]);
      const cost = steps.includes("pay") ? 1 : 0;
      expect(await keptOf(app)).toMatchObject({ status: "finished", cost, undone: [] });
    },
  );

  const abortedCases = trees.map(([name, start, input, steps]) => {
    const step = steps.includes("pay") ? "pay" : (steps[0] ?? "");
    return { name, start, input, steps, step, at: steps.indexOf(step) };
  });

  it.each(abortedCases)(
    "Immediate during $step of $name ended by its abort signal: nothing stored, the step runs again after unpause",
    async ({ start, input, steps, step, at }) => {
      const app = await started();
      during(step, abortedByPause(app));

      expectParked(await run(app, start, input), steps.slice(0, at + 1));
      expect(await app.unpause(THREAD, operator)).toMatchObject({
        status: ExecutionStatus.Finished,
      });

      expect(tree.ran).toEqual([...steps.slice(0, at + 1), ...steps.slice(at)]);
      expect(tree.errors).toEqual([]);
      expect(await keptOf(app)).toMatchObject({ status: "finished", undone: [] });
    },
  );

  it.each([InterruptMode.AfterStep, InterruptMode.Immediate])(
    "#1852: %s, the application restarted, unpaused: a step returning normally is stored, the child goes on from its own checkpoint",
    async (mode) => {
      const first = await started();
      during("pay", pausedBy(first, mode));
      expectParked(await run(first, RootStart), ["before", "first", "pay"]);
      await stopped(first);

      const second = await started();
      expect(await second.unpause(THREAD, operator)).toMatchObject({
        status: ExecutionStatus.Finished,
      });
      expect(tree.ran).toEqual(["before", "first", "pay", "last", "after", "end"]);
      expect(tree.errors).toEqual([]);
      expect(await keptOf(second)).toMatchObject({ status: "finished", cost: 1, undone: [] });
    },
  );

  it("paused at one step, unpaused, paused at the next: every step ran once", async () => {
    const app = await started();
    during("first", pausedBy(app, InterruptMode.AfterStep));
    during("pay", pausedBy(app, InterruptMode.AfterStep));

    expectParked(await run(app, RootStart), ["before", "first"]);
    expectParked(await app.unpause(THREAD, operator), ["before", "first", "pay"]);
    expect(await app.unpause(THREAD, operator)).toMatchObject({ status: ExecutionStatus.Finished });
    expect(tree.ran).toEqual(["before", "first", "pay", "last", "after", "end"]);
  });

  it("#1852: paused twice during one step, the second Immediate, body returns normally: parked once, late write stored, the step runs once", async () => {
    const app = await started();
    during("pay", async () => {
      await app.pause(THREAD, operator);
      await app.pause(THREAD, { mode: InterruptMode.Immediate, ...operator });
    });

    expectParked(await run(app, RootStart), ["before", "first", "pay"]);
    expect(await app.unpause(THREAD, operator)).toMatchObject({ status: ExecutionStatus.Finished });
    expect(tree.ran).toEqual(["before", "first", "pay", "last", "after", "end"]);
    expect(await keptOf(app)).toMatchObject({ status: "finished", cost: 1, undone: [] });
  });

  it("AfterStep during the child's step while its sibling is at work: the sibling's step ends and is not run again", async () => {
    const app = await started();
    const ended = gate();
    during("sibling", () => ended.opened);
    during("first", async () => {
      await app.pause(THREAD, operator);
      setImmediate(ended.open);
    });

    expectParked(await run(app, ParallelStart), ["sibling", "first"]);
    expect(await app.unpause(THREAD, operator)).toMatchObject({ status: ExecutionStatus.Finished });
    expect(tree.ran).toEqual(["sibling", "first", "pay", "last", "joined"]);
  });

  it("AfterStep during the sibling's step while the child is at work: the child's step ends and is not run again", async () => {
    const app = await started();
    const [atWork, ended] = [gate(), gate()];
    during("first", () => {
      atWork.open();
      return ended.opened;
    });
    during("sibling", async () => {
      await atWork.opened;
      await app.pause(THREAD, operator);
      setImmediate(ended.open);
    });

    expectParked(await run(app, ParallelStart), ["sibling", "first"]);
    expect(await app.unpause(THREAD, operator)).toMatchObject({ status: ExecutionStatus.Finished });
    expect(tree.ran).toEqual(["sibling", "first", "pay", "last", "joined"]);
  });
});

describe("#1341c: what a pause meets stays what it is", () => {
  it("a cancel of the paused tree: cancelled, the payment undone once", async () => {
    const app = await started();
    during("pay", pausedBy(app, InterruptMode.AfterStep));
    expectParked(await run(app, RootStart), ["before", "first", "pay"]);

    await app.cancel(THREAD, operator);

    expect(tree.ran).toEqual(["before", "first", "pay", "refund"]);
    expect((await keptOf(app)).status).toBe("cancelled");
    await expect(app.unpause(THREAD, operator)).rejects.toThrow();
  });

  it.each([InterruptMode.AfterStep, InterruptMode.Immediate])(
    "a cancel beside the pause (%s), during the child's step: cancelled, the payment undone once",
    async (mode) => {
      const app = await started();
      during("last", async () => {
        await app.pause(THREAD, { mode, ...operator });
        await app.cancel(THREAD, operator);
      });

      expect(await run(app, RootStart)).toMatchObject({ status: ExecutionStatus.Cancelled });
      expect(tree.ran).toEqual(["before", "first", "pay", "last", "refund"]);
      expect((await keptOf(app)).status).toBe("cancelled");
      await expect(app.unpause(THREAD, operator)).rejects.toThrow();
    },
  );

  it("the child's step runs out of its time after an AfterStep pause was asked: failed, the payment undone once", async () => {
    const app = await started();
    during("brief", async (signal) => {
      const aborted = new Promise((resolve) => {
        signal.addEventListener("abort", resolve, { once: true });
      });
      await app.pause(THREAD, operator);
      await aborted;
    });

    await expect(run(app, TimedStart)).rejects.toBeInstanceOf(StepError);
    expect(tree.ran).toEqual(["pay", "brief", "refund"]);
    expect((await keptOf(app)).status).toBe("failed");
  });

  it("the child's step fails after an AfterStep pause was asked: failed, the payment undone once", async () => {
    const app = await started();
    during("last", async () => {
      await app.pause(THREAD, operator);
      throw new Error("declined");
    });

    await expect(run(app, RootStart)).rejects.toThrow("declined");
    expect(tree.ran).toEqual(["before", "first", "pay", "last", "refund"]);
    expect((await keptOf(app)).status).toBe("failed");
  });

  it("the child's step fails after an AfterStep pause was asked, its parent takes the failure: parked before the side path, which runs once", async () => {
    const app = await started();
    during("last", async () => {
      await app.pause(THREAD, operator);
      throw new Error("declined");
    });

    expect(await run(app, GuardedStart)).toMatchObject({
      status: ExecutionStatus.Paused,
      isExternallyPaused: true,
    });
    expect(tree.ran).toEqual(["first", "pay", "last", "refund"]);
    expect(await app.unpause(THREAD, operator)).toMatchObject({ status: ExecutionStatus.Finished });
    expect(tree.ran).toEqual(["first", "pay", "last", "refund", "fallback"]);
    expect(tree.errors).toEqual(["leaf-workflow"]);
  });

  it("an Immediate pause at the write of the child's failure: the failed step never runs again, the payment is undone once", async () => {
    const app = await started();
    during("last", () => Promise.reject(new Error("declined")));
    atErrorWrite(pausedBy(app, InterruptMode.Immediate));

    expectParked(await run(app, GuardedStart), ["first", "pay", "last"]);
    expect(await app.unpause(THREAD, operator)).toMatchObject({ status: ExecutionStatus.Finished });
    expect(tree.ran).toEqual(["first", "pay", "last", "refund", "fallback"]);
    expect(tree.errors).toEqual(["leaf-workflow"]);
  });

  it("the same for a child whose own child paid and finished: the payment is undone once", async () => {
    const app = await started();
    during("after", () => Promise.reject(new Error("declined")));
    atErrorWrite(pausedBy(app, InterruptMode.Immediate));

    expectParked(await run(app, RootStart), ["before", "first", "pay", "last", "after"]);
    await expect(app.unpause(THREAD, operator)).rejects.toThrow("declined");
    expect(tree.ran).toEqual(["before", "first", "pay", "last", "after", "refund"]);
    expect((await keptOf(app)).status).toBe("failed");
  });

  it("a sibling fails after the child was refused its next step: failed after the unpause, the payment undone once", async () => {
    const app = await started();
    const failing = gate();
    during("sibling", async () => {
      await failing.opened;
      throw new Error("declined");
    });
    during("pay", async () => {
      await app.pause(THREAD, operator);
      setImmediate(failing.open);
    });

    expectParked(await run(app, ParallelStart), ["sibling", "first", "pay"]);
    await expect(app.unpause(THREAD, operator)).rejects.toThrow("declined");
    expect(tree.ran.filter((name) => name === "pay")).toHaveLength(1);
    expect(tree.ran.filter((name) => name === "refund")).toHaveLength(1);
    expect(tree.ran).not.toContain("joined");
    expect((await keptOf(app)).status).toBe("failed");
  });

  it("a sibling fails before the child is refused its next step: the child is cancelled and undone, never run on", async () => {
    const app = await started();
    const failing = gate();
    during("sibling", async () => {
      await failing.opened;
      throw new Error("declined");
    });
    during("pay", async (signal) => {
      await app.pause(THREAD, operator);
      const aborted = new Promise((resolve) => {
        signal.addEventListener("abort", resolve, { once: true });
      });
      failing.open();
      await aborted;
    });

    await expect(run(app, ParallelStart)).rejects.toThrow("declined");
    expect(tree.ran).toEqual(["sibling", "first", "pay", "refund"]);
    expect((await keptOf(app)).status).toBe("failed");
  });

  it("an AfterStep stop met by a branch before it starts: stopped, no item runs on", async () => {
    const app = await started();
    during("one", () => app.stop(THREAD, operator));

    expect(await run(app, QueueStart, ITEMS)).toMatchObject({ status: ExecutionStatus.Stopped });
    expect(tree.ran).toEqual(["one"]);
    expect((await keptOf(app)).status).toBe("stopped");
  });
});
