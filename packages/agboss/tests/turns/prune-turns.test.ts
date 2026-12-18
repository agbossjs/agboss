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
