/**
 * #1878: where an execution stands, from its checkpoints alone — what changes the digest, what only waits, and that a position that cannot be
 * read is none (the caller then takes it for progress).
 */
import { describe, expect, it, vi } from "vitest";
import { positionOf, type PositionSources } from "../../src/app/takeover-position.js";
import type { ExecutionGraph } from "../../src/flow/runtime/build.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";
import { asFixture } from "../helpers/as-fixture.js";

interface Thread {
  readonly head: string;
  readonly tasks: readonly { id: string; name: string; interrupts: { value: unknown }[] }[];
  readonly writes?: readonly (readonly [string, string, unknown])[];
}

interface World {
  readonly threads: Readonly<Record<string, Thread>>;
  /** What is stored under a task: `<thread>|<name>:<id>`. */
  readonly under?: Readonly<Record<string, { id: string; values?: unknown }>>;
}

const task = (id: string, ...interrupts: unknown[]) => ({
  id,
  name: "step",
  interrupts: interrupts.map((value) => ({ value })),
});

interface Config {
  readonly configurable: { readonly thread_id: string; readonly checkpoint_ns?: string };
}

function graphOf({ threads, under = {} }: World): ExecutionGraph {
  const graph = {
    checkpointer: {
      getTuple: ({ configurable: { thread_id: thread, checkpoint_ns: at } }: Config) => {
        if (at !== undefined) {
          const stored = under[`${thread}|${at}`];
          return Promise.resolve(
            stored && {
              checkpoint: {
                id: stored.id,
                channel_values: "values" in stored ? stored.values : {},
              },
            },
          );
        }
        const found = threads[thread];
        return Promise.resolve(
          found && { checkpoint: { id: found.head }, pendingWrites: found.writes ?? [] },
        );
      },
    },
    getState: ({ configurable }: Config) =>
      threads[configurable.thread_id] === undefined
        ? Promise.reject(new Error("no such thread"))
        : Promise.resolve({ tasks: threads[configurable.thread_id]?.tasks }),
    getSubgraphsAsync: async function* () {
      await Promise.resolve();
      yield ["step", graph];
    },
  };
  return asFixture<ExecutionGraph>(graph);
}

const sources = (rest: Partial<PositionSources> = {}): PositionSources => ({
  tenantId: "acme",
  isPending: (value) => value === "asked",
  ...rest,
});

const of = (world: World, rest?: Partial<PositionSources>) =>
  positionOf(sources(rest), graphOf(world), "root");

const queueOf = (status: ExecutionRecordStatus | undefined): PositionSources["queue"] =>
  asFixture<NonNullable<PositionSources["queue"]>>({
    findByTenantIdAndExecutionId: () =>
      Promise.resolve(status === undefined ? undefined : { status }),
  });

const marker = { id: "m", values: { childThread: "child", child: { executionId: "child-1" } } };
const withChild = (child: Thread): World => ({
  threads: { root: { head: "1", tasks: [task("t")] }, child },
  under: { "root|step:t": marker },
});

describe("#1878: the digest of a position", () => {
  const one = { head: "1", tasks: [task("a"), task("b")] };

  it("is the same while nothing is finished, and short", async () => {
    const first = await of({ threads: { root: one } });
    const second = await of({ threads: { root: one } });

    expect(first).toEqual(second);
    expect(typeof first?.digest).toBe("string");
    expect(first?.digest).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(first?.digest).toHaveLength(22);
    expect(first?.isIdle).toBe(false);
  });

  it("is another once the head moved, a branch finished, a loop under a step or a child's thread moved", async () => {
    const loop = (id: string) => ({ "root|step:a": { id } });
    const worlds: World[] = [
      { threads: { root: one } },
      { threads: { root: { ...one, head: "2" } } },
      { threads: { root: { ...one, writes: [["a", "result", 1]] } } },
      { threads: { root: one }, under: loop("1") },
      { threads: { root: one }, under: loop("2") },
      withChild({ head: "1", tasks: [task("c")] }),
      withChild({ head: "2", tasks: [task("c")] }),
    ];
    const digests = await Promise.all(worlds.map(async (world) => (await of(world))?.digest));

    expect(new Set(digests).size).toBe(worlds.length);
    expect(digests).not.toContain(undefined);
  });

  it("reads every one of many branches once in batches", async () => {
    const tasks = Array.from({ length: 40 }, (_, at) => task(`t${String(at)}`));
    const world = { threads: { root: { head: "1", tasks } } };
    let tupleReads = 0;
    const base = graphOf(world);
    const counted = asFixture<ExecutionGraph>({
      checkpointer: {
        getTuple: (config: Config) => {
          tupleReads += 1;
          return base.checkpointer && typeof base.checkpointer === "object"
            ? base.checkpointer.getTuple(config)
            : Promise.resolve(undefined);
        },
      },
      getState: (config: Config) => base.getState(config),
      getSubgraphsAsync: (namespace?: string) => base.getSubgraphsAsync(namespace),
    });

    const before = await positionOf(sources(), counted, "root");
    expect(tupleReads).toBe(41); // 1 root + 40 tasks, each read once
    const after = await of({ ...world, under: { "root|step:t39": { id: "1" } } });

    expect(after?.digest).not.toBe(before?.digest);
  });

  it("produces the same digest regardless of finished write order and distinguishes missing vs empty pendingWrites", async () => {
    const sorted = await of({
      threads: {
        root: {
          head: "1",
          tasks: [task("a"), task("b")],
          writes: [
            ["a", "result", 1],
            ["b", "result", 2],
          ],
        },
      },
    });
    const reversed = await of({
      threads: {
        root: {
          head: "1",
          tasks: [task("a"), task("b")],
          writes: [
            ["b", "result", 2],
            ["a", "result", 1],
          ],
        },
      },
    });
    expect(reversed?.digest).toBe(sorted?.digest);

    const noWritesProp = asFixture<ExecutionGraph>({
      checkpointer: {
        getTuple: () => Promise.resolve({ checkpoint: { id: "1" } }),
      },
      getState: () => Promise.resolve({ tasks: [] }),
    });
    const emptyWrites = asFixture<ExecutionGraph>({
      checkpointer: {
        getTuple: () => Promise.resolve({ checkpoint: { id: "1" }, pendingWrites: [] }),
      },
      getState: () => Promise.resolve({ tasks: [] }),
    });
    expect((await positionOf(sources(), noWritesProp, "root"))?.digest).toBe(
      (await positionOf(sources(), emptyWrites, "root"))?.digest,
    );

    const oneWrite = asFixture<ExecutionGraph>({
      checkpointer: {
        getTuple: () =>
          Promise.resolve({ checkpoint: { id: "1" }, pendingWrites: [["a", "__resume__", 1]] }),
      },
      getState: () => Promise.resolve({ tasks: [task("a")] }),
    });
    const zeroWrite = asFixture<ExecutionGraph>({
      checkpointer: {
        getTuple: () => Promise.resolve({ checkpoint: { id: "1" }, pendingWrites: [] }),
      },
      getState: () => Promise.resolve({ tasks: [task("a")] }),
    });
    expect((await positionOf(sources(), oneWrite, "root"))?.digest).not.toBe(
      (await positionOf(sources(), zeroWrite, "root"))?.digest,
    );
  });

  it("uses the child subgraph returned for the task node and falls back to parent graph when none is yielded", async () => {
    const childGraph = asFixture<ExecutionGraph>({
      checkpointer: {
        getTuple: () => Promise.resolve({ checkpoint: { id: "c-head" }, pendingWrites: [] }),
      },
      getState: () => Promise.resolve({ tasks: [task("c-task", "asked")] }),
    });
    const seenNodes: (string | undefined)[] = [];
    const parentGraph = asFixture<ExecutionGraph>({
      checkpointer: {
        getTuple: ({ configurable: { thread_id: thread, checkpoint_ns: at } }: Config) => {
          if (at !== undefined)
            return Promise.resolve(
              thread === "root"
                ? { checkpoint: { id: "m", channel_values: { childThread: "child" } } }
                : { checkpoint: { id: "c-sub", channel_values: {} } },
            );
          return Promise.resolve(
            thread === "root"
              ? { checkpoint: { id: "r-head" }, pendingWrites: [] }
              : { checkpoint: { id: "fallback" }, pendingWrites: [] },
          );
        },
      },
      getState: ({ configurable: { thread_id: thread } }: Config) =>
        Promise.resolve({
          tasks: thread === "root" ? [task("t")] : [task("fallback-task")],
        }),
      getSubgraphsAsync: async function* (namespace?: string) {
        seenNodes.push(namespace);
        await Promise.resolve();
        if (namespace === "step") yield ["step", childGraph];
      },
    });
    const withSubgraph = await positionOf(sources(), parentGraph, "root");
    expect(seenNodes).toEqual(["step"]);
    expect(withSubgraph?.isIdle).toBe(true);

    const noSubgraph = asFixture<ExecutionGraph>({
      checkpointer: parentGraph.checkpointer,
      getState: (config: Config) => parentGraph.getState(config),
      getSubgraphsAsync: async function* () {
        await Promise.resolve();
        yield* [];
      },
    });
    const fellBack = await positionOf(sources(), noSubgraph, "root");
    expect(fellBack?.isIdle).toBe(false);
    expect(fellBack?.steps).toEqual(["step"]);
  });
});

describe("#1878: what only waits", () => {
  const rootWith = (...tasks: Thread["tasks"][number][]): World => ({
    threads: { root: { head: "1", tasks } },
  });

  it("a pause without an answer; one with its answer works", async () => {
    expect((await of(rootWith(task("a", "asked"))))?.isIdle).toBe(true);
    expect((await of(rootWith(task("a", "answered"))))?.isIdle).toBe(false);
  });

  it("not while one branch beside the pause still works; again once that one finished", async () => {
    const both = [task("a", "asked"), task("b")];
    const finished = { head: "1", tasks: both, writes: [["b", "result", 1] as const] };

    expect(await of(rootWith(...both))).toMatchObject({ isIdle: false, steps: ["step"] });
    expect((await of({ threads: { root: finished } }))?.isIdle).toBe(true);
  });

  it("a step that took its resume and died has finished nothing", async () => {
    const world = {
      threads: {
        root: { head: "1", tasks: [task("a")], writes: [["a", "__resume__", 1] as const] },
      },
    };

    expect((await of(world))?.isIdle).toBe(false);

    const waiting = {
      threads: {
        root: {
          head: "1",
          tasks: [task("a", "asked")],
          writes: [["a", "__resume__", 1] as const],
        },
      },
    };

    expect((await of(waiting))?.isIdle).toBe(true);
  });

  it("nothing in progress is no wait: the next step was not begun", async () => {
    expect(await of(rootWith())).toMatchObject({ isIdle: false, steps: [] });
  });

  it("a child another worker runs, while its row is open", async () => {
    const world = withChild({ head: "1", tasks: [task("c")] });
    const idle = async (status: ExecutionRecordStatus | undefined) =>
      (await of(world, { queue: queueOf(status) }))?.isIdle;

    expect(await idle(ExecutionRecordStatus.Queued)).toBe(true);
    expect(await idle(ExecutionRecordStatus.Running)).toBe(true);
    expect(await idle(ExecutionRecordStatus.Paused)).toBe(true);
    expect(await idle(ExecutionRecordStatus.Answered)).toBe(false);
    // no row: a child of this process, its own step works
    expect(await idle(undefined)).toBe(false);

    // remote child status changes the digest and steps
    const queued = await of(world, { queue: queueOf(ExecutionRecordStatus.Queued) });
    const running = await of(world, { queue: queueOf(ExecutionRecordStatus.Running) });
    const answered = await of(world, { queue: queueOf(ExecutionRecordStatus.Answered) });
    expect(queued?.steps).toEqual([]);
    expect(running?.steps).toEqual([]);
    expect(answered?.steps).toEqual(["step"]);
    expect(queued?.digest).not.toBe(running?.digest);
  });

  it("ignores null or non-string child executionId markers without querying the queue", async () => {
    const looked: unknown[] = [];
    const queue = asFixture<NonNullable<PositionSources["queue"]>>({
      findByTenantIdAndExecutionId: (_tenant: string, id: string) => {
        looked.push(id);
        return Promise.resolve(undefined);
      },
    });
    const child = { head: "1", tasks: [task("c", "asked")] };
    const waiting = { waitingForChild: { thread: "child", node: "step", isRecursive: false } };
    for (const values of [
      null,
      { childThread: "child", child: null },
      { childThread: "child", child: { executionId: 123 } },
      { childThread: "child" },
    ]) {
      const world: World = {
        threads: { root: { head: "1", tasks: [task("t", waiting)] }, child },
        under: { "root|step:t": { id: "m", values } },
      };
      expect((await of(world, { queue }))?.isIdle).toBe(true);
    }
    expect(looked).toEqual([]);
  });

  it("a child of the same process that waits, found by its marker or by the interrupt of its parent", async () => {
    const child = { head: "1", tasks: [task("c", "asked")] };
    const waiting = { waitingForChild: { thread: "child", node: "step", isRecursive: false } };

    expect((await of(withChild(child)))?.isIdle).toBe(true);
    expect(
      (await of({ threads: { root: { head: "1", tasks: [task("t", waiting)] }, child } }))?.isIdle,
    ).toBe(true);
  });
});

describe("#1878: a position that cannot be read", () => {
  it("is none: an unknown thread, a graph that keeps no checkpoints", async () => {
    expect(await of({ threads: {} })).toBeUndefined();
    const without = asFixture<ExecutionGraph>({ checkpointer: undefined });
    expect(await positionOf(sources(), without, "root")).toBeUndefined();

    const getTuple = vi.fn(() => Promise.resolve(undefined));
    const callable = Object.assign(() => undefined, { getTuple });
    const withCallable = asFixture<ExecutionGraph>({ checkpointer: callable });
    expect(await positionOf(sources(), withCallable, "root")).toBeUndefined();
    expect(getTuple).not.toHaveBeenCalled();
  });
});
