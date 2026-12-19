/**
 * #1661 AC3: `pruneThreadTurns` removes the ended Turns older than the newest `keepLatest` of a thread, and only those:
 * never a `running`, `paused` or `queued` one, never a Turn a compaction has not summarised yet, never another thread's.
 */
import { describe, expect, it } from "vitest";
import { usd } from "../../src/units/index.js";
import { createSqliteTurnStore, type NewTurn, type TurnStatus } from "../../src/turns/index.js";

const turn = (threadId: string, task: string, status: TurnStatus = "answered"): NewTurn => ({
  runId: `run-${task}`,
  threadId,
  tenantId: "default",
  workflow: "b",
  task,
  replyWith: `finish ${task}`,
  status,
  stopReason: "",
  route: [],
  steps: [],
  costUsd: usd(0),
  promptVersion: "p",
  modelVersion: "m",
  replayOf: null,
  configVersion: null,
  configHash: null,
});

async function threadOf(statuses: readonly TurnStatus[], other = false) {
  const store = createSqliteTurnStore(":memory:", () => new Date());
  const thread = await store.createThread({ workflow: "b", tenantId: "default" });
  const elsewhere = await store.createThread({ workflow: "b", tenantId: "default" });
  const turns = [];
  for (const [index, status] of statuses.entries())
    turns.push(await store.append(turn(thread, `t${String(index + 1)}`, status)));
  if (other) await store.append(turn(elsewhere, "other"));
  return { store, thread, elsewhere, turns };
}

const tasksOf = async (
  store: Awaited<ReturnType<typeof threadOf>>["store"],
  thread: string,
): Promise<string[]> => (await store.lastTurns("default", thread, 100)).map(({ task }) => task);

describe("#1661 AC3: pruneThreadTurns", () => {
  it("AC3: removes the ended Turns older than the newest keepLatest, and tells how many", async () => {
    const { store, thread } = await threadOf(Array.from({ length: 6 }, () => "answered" as const));

    const removed = await store.pruneThreadTurns("default", thread, 4);

    expect(removed).toBe(2);
    expect(await tasksOf(store, thread)).toEqual(["t3", "t4", "t5", "t6"]);
  });

  it("AC3: removes nothing from a thread of keepLatest turns or fewer", async () => {
    const { store, thread } = await threadOf(["answered", "answered"]);

    expect(await store.pruneThreadTurns("default", thread, 2)).toBe(0);
    expect(await tasksOf(store, thread)).toEqual(["t1", "t2"]);
  });

  it("AC3: every ended status is removed; a running, paused or queued Turn is left where it is", async () => {
    const { store, thread } = await threadOf([
      "failed",
      "running",
      "cancelled",
      "paused",
      "stopped",
      "queued",
      "guarded",
      "answered",
      "answered",
    ]);

    const removed = await store.pruneThreadTurns("default", thread, 2);

    expect(removed).toBe(4);
    expect(await tasksOf(store, thread)).toEqual(["t2", "t4", "t6", "t8", "t9"]);
  });

  it("AC3: leaves another thread's Turns alone", async () => {
    const { store, thread, elsewhere } = await threadOf(
      Array.from({ length: 5 }, () => "answered" as const),
      true,
    );

    await store.pruneThreadTurns("default", thread, 1);

    expect(await tasksOf(store, elsewhere)).toEqual(["other"]);
  });

  it("AC3: never a Turn the named compaction has not summarised yet", async () => {
    const { store, thread, turns } = await threadOf(
      Array.from({ length: 8 }, () => "answered" as const),
    );
    const [first, second] = turns;
    if (first === undefined || second === undefined) throw new Error("turns");
    // the compaction summarised t1 and t2 only
    await store.addSummary({
      tenantId: "default",
      threadId: thread,
      workflow: "b",
      memory: "queue-memory",
      fromTurnId: first.id,
      toTurnId: second.id,
      turns: 2,
      text: "so far",
      costUsd: usd(0),
    });

    const removed = await store.pruneThreadTurns("default", thread, 2, ["queue-memory"]);

    expect(removed).toBe(2);
    expect(await tasksOf(store, thread)).toEqual(["t3", "t4", "t5", "t6", "t7", "t8"]);
  });

  it("AC3: a compaction that summarised nothing keeps every Turn", async () => {
    const { store, thread } = await threadOf(Array.from({ length: 5 }, () => "answered" as const));

    expect(await store.pruneThreadTurns("default", thread, 1, ["queue-memory"])).toBe(0);
    expect(await tasksOf(store, thread)).toHaveLength(5);
  });

  it.each([0, -1, 1.5, Number.NaN])("AC3: keepLatest %s is refused", async (keepLatest) => {
    const { store, thread } = await threadOf(["answered"]);

    await expect(store.pruneThreadTurns("default", thread, keepLatest)).rejects.toThrow(
      new RangeError("keepLatest is a whole number from 1"),
    );
  });
});

describe("#1661 AC3: a run something else still reads its outcome from is pinned", () => {
  const isIn = (pinned: readonly string[], asked: string[] = []) => {
    return (tree: { tenantId: string; rootExecutionId: string }): Promise<boolean> => {
      expect(tree.tenantId).toBe("default");
      asked.push(tree.rootExecutionId);
      return Promise.resolve(pinned.includes(tree.rootExecutionId));
    };
  };

  it("AC3: a pinned Turn stays, the others go, and only the Turns due are asked about", async () => {
    const { store, thread } = await threadOf([
      "answered",
      "failed",
      "answered",
      "answered",
      "answered",
    ]);
    const asked: string[] = [];

    const removed = await store.pruneThreadTurns("default", thread, 2, [], isIn(["run-t2"], asked));

    expect(removed).toBe(2);
    expect(await tasksOf(store, thread)).toEqual(["t2", "t4", "t5"]);
    expect(asked.toSorted()).toEqual(["run-t1", "run-t2", "run-t3"]);
  });

  it("AC3: a Turn that was pinned goes at the next prune once it is not", async () => {
    const { store, thread } = await threadOf(["answered", "answered", "answered", "answered"]);
    const pinned = ["run-t1"];

    await store.pruneThreadTurns("default", thread, 1, [], isIn(pinned));
    expect(await tasksOf(store, thread)).toEqual(["t1", "t4"]);
    pinned.length = 0;
    const removed = await store.pruneThreadTurns("default", thread, 1, [], isIn(pinned));

    expect(removed).toBe(1);
    expect(await tasksOf(store, thread)).toEqual(["t4"]);
  });

  it("AC3: nobody is asked when the window removes nothing, and a Turn of no run is removed unasked", async () => {
    const store = createSqliteTurnStore(":memory:", () => new Date());
    const thread = await store.createThread({ workflow: "b", tenantId: "default" });
    await store.append({ ...turn(thread, "t1"), runId: null });
    await store.append(turn(thread, "t2"));
    const asked: string[] = [];

    expect(await store.pruneThreadTurns("default", thread, 2, [], isIn([], asked))).toBe(0);
    const removed = await store.pruneThreadTurns("default", thread, 1, [], isIn([], asked));

    expect(removed).toBe(1);
    expect(asked).toEqual([]);
    expect(await tasksOf(store, thread)).toEqual(["t2"]);
  });

  it("AC3: a backlog of a thousand Turns is pruned, the pinned ones of it kept", async () => {
    const store = createSqliteTurnStore(":memory:", () => new Date());
    const thread = await store.createThread({ workflow: "b", tenantId: "default" });
    for (let index = 1; index <= 1_103; index += 1)
      await store.append(turn(thread, `t${String(index)}`));
    const pinned = ["run-t3", "run-t500", "run-t501", "run-t1000", "run-t1100"];

    const removed = await store.pruneThreadTurns("default", thread, 2, [], isIn(pinned));

    expect(removed).toBe(1_101 - pinned.length);
    expect((await tasksOf(store, thread)).toSorted()).toEqual(
      ["t1000", "t1100", "t1102", "t1103", "t3", "t500", "t501"].toSorted(),
    );
  });
});
