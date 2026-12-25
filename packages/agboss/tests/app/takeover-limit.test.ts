/**
 * #1878: an execution whose process dies again and again at one step is held, not started without end. What counts is a holder that died or
 * hung with nothing finished since the last takeover: never an orderly stop, never a tree that only waits, and any progress — a step, a
 * step of a child in the same process, a turn of an agent's loop — begins the count anew, as a lift does.
 */
import { beforeEach, describe, expect } from "vitest";
import {
  ChildExecutionQueueRepository,
  ExecutionRecordRepository,
  ExecutionRecordStatus,
  HoldReason,
} from "../../src/index.js";
import { callTool, replyWith, testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { seconds } from "../../src/units/index.js";
import { answerOf, execute } from "../helpers/flow.js";
import { passLive } from "../helpers/live-time.js";
import { logged, resetLogged } from "../helpers/log.js";
import { until } from "../helpers/until.js";
import {
  ends,
  kill,
  levers,
  resetRecovery,
  seen,
} from "../infrastructure/fixtures/recovery.workflow.js";
import {
  AgentWorkflowStart,
  ApprovedJobTool,
  cureAll,
  deadly,
  DefaultLimitApplication,
  HoldFailsApplication,
  holdStore,
  JobDto,
  JobTool,
  NestedWorkflowStart,
  NoLimitApplication,
  resetDeadly,
  StepsWorkflowStart,
  StrictLimitApplication,
  TwoTakeoversApplication,
  WaitingWorkflowStart,
  WorkerAgent,
} from "./fixtures/takeover-limit.workflow.js";

const five = testWith(DefaultLimitApplication, { storage: "listed", instances: 5 });
const strict = testWith(StrictLimitApplication, { storage: "listed", instances: 3 });
const two = testWith(TwoTakeoversApplication, { storage: "listed", instances: 3 });
const ten = testWith(DefaultLimitApplication, { storage: "listed", instances: 10 });
const failing = testWith(HoldFailsApplication, { storage: "listed", instances: 4 });
const unlimited = testWith(NoLimitApplication, { storage: "listed", instances: 6 });

const INPUT = { text: "go" };

beforeEach(() => {
  resetRecovery();
  resetDeadly();
  resetLogged();
});

const instance = (apps: readonly TestApp[], index: number): TestApp => {
  const found = apps[index];
  if (found === undefined) throw new Error(`the test runs no instance ${String(index)}`);
  return found;
};

async function ready(apps: readonly TestApp[]): Promise<void> {
  for (const app of apps) await app.ready();
}

/** Until `count` steps started, however often one did. */
const started = (count: number): Promise<void> =>
  until(() => deadly.starts.length >= count, `${String(count)} steps started`);

/** The instance that took a lease last dies, and its lease runs out. */
async function crash(clock: VirtualClock): Promise<void> {
  const holder = seen.leases.at(-1)?.holderInstanceId;
  if (holder === undefined) throw new Error("no instance holds a lease");
  kill(holder);
  await passLive(clock, seconds(31));
}

/** How often the log warned of a takeover without progress. */
const takenOverAgain = (): number =>
  logged.filter((line) => line.code === "execution.taken-over-again").length;

/** An instance still alive. */
const alive = (apps: readonly TestApp[]): TestApp => {
  const index = apps.findIndex((_, at) => !levers.dead.has(`instance-${String(at + 1)}`));
  return instance(apps, index);
};

async function heldTrees(app: TestApp): Promise<readonly { readonly reason: string }[]> {
  return (await app.listHeld()).items;
}

const untilHeld = (app: TestApp): Promise<void> =>
  until(async () => (await heldTrees(app)).length > 0, "a held tree");

describe("#1878: a step that takes its process down each time", () => {
  five(
    "is held at the third takeover, before the step starts once more; never failed",
    async ({ apps, clock }) => {
      deadly.steps.add("first");
      await ready(apps);
      execute(instance(apps, 0), StepsWorkflowStart, INPUT).catch(() => undefined);
      await started(1);
      await crash(clock);
      await started(2);
      const warnedAtFirst = takenOverAgain();
      await crash(clock);
      await started(3);
      await crash(clock);
      const app = alive(apps);
      await untilHeld(app);
      await passLive(clock, seconds(90));

      const { items } = await app.listHeld();
      expect(items).toMatchObject([{ reason: HoldReason.TakeoverLimit }]);
      expect(deadly.starts).toEqual(["first", "first", "first"]);
      expect(warnedAtFirst).toBe(0);
      expect(takenOverAgain()).toBe(2);
      expect(seen.errors).toEqual([]);
      const record = await app
        .resolve(ExecutionRecordRepository)
        .findByTenantIdAndRunId("default", items[0]?.executionId ?? "");
      expect(record?.status).not.toBe(ExecutionRecordStatus.Failed);
    },
  );

  five(
    "a lift gives it its attempts anew, and it goes on from the step",
    async ({ apps, clock }) => {
      deadly.steps.add("first");
      await ready(apps);
      execute(instance(apps, 0), StepsWorkflowStart, INPUT).catch(() => undefined);
      for (const times of [1, 2, 3]) {
        await started(times);
        await crash(clock);
      }
      const app = alive(apps);
      await untilHeld(app);
      const [held] = (await app.listHeld()).items;

      await app.liftHold({ executionId: held?.executionId ?? "" });
      await passLive(clock, seconds(31));
      await started(4);
      await crash(clock);
      await started(5); // the first takeover since the lift: far from the limit
      expect(await heldTrees(alive(apps))).toEqual([]);
      cureAll();
      await ends(1);
    },
  );

  unlimited("without a limit it is taken over each time", async ({ apps, clock }) => {
    deadly.steps.add("first");
    await ready(apps);
    execute(instance(apps, 0), StepsWorkflowStart, INPUT).catch(() => undefined);
    for (const times of [1, 2, 3, 4, 5]) {
      await started(times);
      await crash(clock);
    }
    await started(6);

    expect(await heldTrees(alive(apps))).toEqual([]);
    cureAll();
    await ends(1);
  });
});

describe("#1878: a step that a person approved", () => {
  two(
    "counts once it works, though its answered pause still shows",
    async ({ apps, clock, mockModel }) => {
      mockModel(WorkerAgent).thenReturn(callTool(ApprovedJobTool, { text: "first" }));
      deadly.steps.add("first");
      await ready(apps);
      const paused = await execute(instance(apps, 0), AgentWorkflowStart, INPUT);
      instance(apps, 0)
        .resume(answerOf(paused, { approved: true }))
        .catch(() => undefined);
      await started(1);
      await crash(clock);
      await started(2);
      await crash(clock);
      await untilHeld(alive(apps));

      expect(deadly.starts).toEqual(["first", "first"]);
    },
  );
});

describe("#1878: progress begins the count anew", () => {
  two("a finished step", async ({ apps, clock }) => {
    deadly.steps.add("first").add("second");
    await ready(apps);
    execute(instance(apps, 0), StepsWorkflowStart, INPUT).catch(() => undefined);
    await started(1);
    deadly.steps.delete("first");
    await crash(clock);
    await started(3);
    deadly.steps.delete("second");
    await crash(clock);
    await ends(1);

    expect(deadly.starts).toEqual(["first", "first", "second", "second"]);
    expect(seen.ends).toHaveLength(1);
  });

  two("a finished step of a child in the same process", async ({ apps, clock }) => {
    deadly.steps.add("first").add("second");
    await ready(apps);
    execute(instance(apps, 0), NestedWorkflowStart, INPUT).catch(() => undefined);
    await started(1);
    deadly.steps.delete("first");
    await crash(clock);
    await started(3);
    deadly.steps.delete("second");
    await crash(clock);
    await ends(2);

    expect(deadly.starts).toEqual(["first", "first", "second", "second"]);
    expect(seen.ends.map((end) => end.finish)).toEqual([
      "steps-workflow-finish",
      "nested-workflow-finish",
    ]);
  });

  two("without it the child's step counts as the root's", async ({ apps, clock }) => {
    deadly.steps.add("first");
    await ready(apps);
    execute(instance(apps, 0), NestedWorkflowStart, INPUT).catch(() => undefined);
    await started(1);
    await crash(clock);
    await started(2);
    await crash(clock);
    await untilHeld(alive(apps));

    expect(deadly.starts).toEqual(["first", "first"]);
  });

  two("a finished turn of an agent's loop", async ({ apps, clock, mockModel }) => {
    mockModel(WorkerAgent).thenReturn(
      callTool(JobTool, { text: "first" }),
      callTool(JobTool, { text: "second" }),
      replyWith(JobDto, { text: "Done." }),
    );
    deadly.steps.add("first").add("second");
    await ready(apps);
    execute(instance(apps, 0), AgentWorkflowStart, INPUT).catch(() => undefined);
    await started(1);
    deadly.steps.delete("first");
    await crash(clock);
    await started(3);
    deadly.steps.delete("second");
    await crash(clock);
    await ends(1);

    expect(deadly.starts).toEqual(["first", "first", "second", "second"]);
    expect(seen.ends).toHaveLength(1);
  });
});

/** The child's worker dies and its lease runs out; its parent's holder, when that is another instance, lives on. */
async function crashChild(app: TestApp, clock: VirtualClock): Promise<void> {
  const [root] = seen.leases;
  const child = seen.leases.find((lease) => lease.rootExecutionId !== root?.rootExecutionId);
  const row = await app
    .resolve(ChildExecutionQueueRepository)
    .findByTenantIdAndExecutionId("default", child?.rootExecutionId ?? "");
  if (row?.instanceId === undefined) throw new Error("no worker claimed the child");
  kill(row.instanceId);
  await passLive(clock, seconds(62));
}

describe("#1878: a tree that shares its processes with one that takes them down", () => {
  ten(
    "goes on as long as it finishes a step between two deaths, though it lost as many",
    async ({ apps, clock, mockModel }) => {
      mockModel(WorkerAgent).thenReturn(
        ...["one", "two", "three"].map((text) => callTool(JobTool, { text })),
        replyWith(JobDto, { text: "Done." }),
      );
      for (const name of ["first", "one", "two", "three"]) deadly.steps.add(name);
      await ready(apps);
      const [culprit, neighbour] = [StepsWorkflowStart, AgentWorkflowStart];
      execute(instance(apps, 0), culprit, INPUT).catch(() => undefined);
      execute(instance(apps, 0), neighbour, INPUT, { threadId: "neighbour" }).catch(
        () => undefined,
      );
      const times = (name: string) => deadly.starts.filter((start) => start === name).length;
      for (const [index, job] of ["one", "two", "three"].entries()) {
        await until(() => times("first") > index && times(job) > 0, `both at work, ${job}`);
        // the job ends in the process that takes the tree over
        deadly.steps.delete(job);
        const roots = new Set(seen.leases.map((lease) => lease.rootExecutionId));
        for (const root of roots)
          kill(
            String(
              seen.leases.findLast((lease) => lease.rootExecutionId === root)?.holderInstanceId,
            ),
          );
        await passLive(clock, seconds(31));
      }
      const app = alive(apps);
      await untilHeld(app);
      await ends(1);

      expect(seen.ends.map((end) => end.finish)).toEqual(["agent-workflow-finish"]);
      expect((await app.listHeld()).items).toHaveLength(1);
      expect(times("first")).toBe(3);
      cureAll();
    },
  );
});

describe("#1878: a store that fails between the count and the hold", () => {
  failing("costs one more start, and the next death holds the tree", async ({ apps, clock }) => {
    deadly.steps.add("first");
    holdStore.failures = 1;
    await ready(apps);
    execute(instance(apps, 0), StepsWorkflowStart, INPUT).catch(() => undefined);
    for (const times of [1, 2]) {
      await started(times);
      await crash(clock);
    }
    // the hold was not written, and the lease was given back: the next sweep finds no death to count
    await passLive(clock, seconds(31));
    await started(3);
    expect(holdStore.failures).toBe(0);
    expect(await heldTrees(alive(apps))).toEqual([]);
    await crash(clock);
    const app = alive(apps);
    await untilHeld(app);
    await passLive(clock, seconds(90));

    expect(deadly.starts).toEqual(["first", "first", "first"]);
    expect((await app.listHeld()).items).toMatchObject([
      { detail: expect.stringMatching(/lost its process 3 times in first-action/) },
    ]);
    expect(seen.errors).toEqual([]);
  });
});

describe("#1878: a child on another worker", () => {
  five(
    "that takes its worker down each time has its tree held at the third takeover, and a lift gives it its attempts anew",
    async ({ apps, clock }) => {
      deadly.steps.add("first");
      await ready(apps);
      execute(instance(apps, 0), WaitingWorkflowStart, INPUT).catch(() => undefined);
      for (const times of [1, 2, 3]) {
        await started(times);
        await crashChild(instance(apps, 0), clock);
      }
      const app = alive(apps);
      await untilHeld(app);
      await passLive(clock, seconds(90));

      const [held] = (await app.listHeld()).items;
      expect(held).toMatchObject({ reason: HoldReason.TakeoverLimit });
      expect(deadly.starts).toEqual(["first", "first", "first"]);
      expect(takenOverAgain()).toBe(2);
      expect(
        logged.findLast((line) => line.code === "execution.taken-over-again")?.message,
      ).toMatch(/lost its process 3 times in first-action, without finishing a step/);
      expect(seen.errors).toEqual([]);

      cureAll();
      await app.liftHold({ executionId: held?.executionId ?? "" });
      await passLive(clock, seconds(62));
      await ends(2);
      expect(await heldTrees(app)).toEqual([]);
    },
  );
});

describe("#1878: what is no failed attempt", () => {
  strict("an orderly stop, however often", async ({ apps, clock }) => {
    deadly.steps.add("first");
    await ready(apps);
    execute(instance(apps, 0), StepsWorkflowStart, INPUT).catch(() => undefined);
    await started(1);
    for (const times of [2, 3]) {
      const holder = seen.leases.at(-1)?.holderInstanceId ?? "";
      const closed = instance(apps, Number(holder.split("-")[1]) - 1).close({
        timeout: seconds(5),
      });
      await passLive(clock, seconds(5));
      await closed;
      if (times === 3) deadly.steps.clear();
      await passLive(clock, seconds(31));
      await started(times);
    }
    await ends(1);

    expect(seen.ends).toHaveLength(1);
  });

  strict("a parent that waits for a child on another worker", async ({ apps, clock }) => {
    deadly.steps.add("first");
    await instance(apps, 1).ready();
    await instance(apps, 0).ready();
    execute(instance(apps, 0), WaitingWorkflowStart, INPUT).catch(() => undefined);
    await started(1);
    kill("instance-2");
    await instance(apps, 2).ready();
    await passLive(clock, seconds(62));

    const [root] = seen.leases;
    expect(
      seen.leases.filter((lease) => lease.rootExecutionId === root?.rootExecutionId).at(-1),
    ).toMatchObject({ token: 2, takenOverFrom: { holderInstanceId: "instance-2", token: 1 } });
    expect(await heldTrees(instance(apps, 1))).toEqual([]);
    cureAll();
    await ends(2);
    expect(deadly.starts).toEqual(["first"]);
  });
});
