/**
 * #1661 AC3: `pruneThreadTurns` removes the ended Turns past a thread's limits, and only those: never a `running`, `paused` or
 * `queued` one, a Turn no compaction has summarised yet last, never another thread's.
 */
import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { bytes, usd } from "../../src/units/index.js";
import { memoryStatusLog } from "../../src/turns/status-log.js";
import { pruneMethods } from "../../src/turns/prune-turns.js";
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
  it("AC3: removes the ended Turns older than the newest maxTurns, and tells how many", async () => {
    const { store, thread } = await threadOf(Array.from({ length: 6 }, () => "answered" as const));

    const { removed } = await store.pruneThreadTurns("default", thread, [{ maxTurns: 4 }]);

    expect(removed).toBe(2);
    expect(await tasksOf(store, thread)).toEqual(["t3", "t4", "t5", "t6"]);
  });

  it("AC3: removes nothing from a thread of maxTurns turns or fewer", async () => {
    const { store, thread } = await threadOf(["answered", "answered"]);

    expect(await store.pruneThreadTurns("default", thread, [{ maxTurns: 2 }])).toEqual({
      removed: 0,
      unsummarised: 0,
    });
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

    const { removed } = await store.pruneThreadTurns("default", thread, [{ maxTurns: 2 }]);

    // C1: the two answered Turns fill the window; the runs that are no Turn keep their own newest two (t6, t7)
    expect(removed).toBe(3);
    expect(await tasksOf(store, thread)).toEqual(["t2", "t4", "t6", "t7", "t8", "t9"]);
  });

  it("AC3: leaves another thread's Turns alone", async () => {
    const { store, thread, elsewhere } = await threadOf(
      Array.from({ length: 5 }, () => "answered" as const),
      true,
    );

    await store.pruneThreadTurns("default", thread, [{ maxTurns: 1 }]);

    expect(await tasksOf(store, elsewhere)).toEqual(["other"]);
  });

  it("AC3: the Turns the named compaction has not summarised stay; when it was skipped they go, and are told", async () => {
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
    const queue = [{ memory: "queue-memory", summaries: 1 }];
    const skipped = [{ memory: "queue-memory", summaries: 1, isSkipped: true }];

    expect(await store.pruneThreadTurns("default", thread, [{ maxTurns: 6 }], queue)).toEqual({
      removed: 2,
      unsummarised: 0,
    });
    expect(await store.pruneThreadTurns("default", thread, [{ maxTurns: 5 }], queue)).toEqual({
      removed: 0,
      unsummarised: 0,
    });
    expect(await store.pruneThreadTurns("default", thread, [{ maxTurns: 5 }], skipped)).toEqual({
      removed: 1,
      unsummarised: 1,
    });

    expect(await tasksOf(store, thread)).toEqual(["t4", "t5", "t6", "t7", "t8"]);
  });

  it("AC3: with several compactions a Turn one of them has yet to read is unsummarised; a failed run never is", async () => {
    const { store, thread, turns } = await threadOf(["answered", "failed", "answered", "answered"]);
    const [first] = turns;
    if (first === undefined) throw new Error("turns");
    await store.addSummary({
      ...{ tenantId: "default", threadId: thread, workflow: "b", memory: "a-memory" },
      ...{ fromTurnId: first.id, toTurnId: first.id, turns: 1, text: "so far", costUsd: usd(0) },
    });

    const pruned = (isASkipped: boolean, isBSkipped: boolean) =>
      store.pruneThreadTurns(
        "default",
        thread,
        [{ maxTurns: 1 }],
        [
          { memory: "a-memory", summaries: 1, isSkipped: isASkipped },
          { memory: "b-memory", summaries: 1, isSkipped: isBSkipped },
        ],
      );

    // b has summarised nothing: only the failed run goes. Without b, what a covers; then the rest
    expect(await pruned(true, false)).toEqual({ removed: 1, unsummarised: 0 });
    expect(await pruned(false, true)).toEqual({ removed: 1, unsummarised: 1 });
    expect(await pruned(true, true)).toEqual({ removed: 1, unsummarised: 1 });
  });

  it.each([0, -1, 1.5, Number.NaN])("AC3: maxTurns %s is refused", async (maxTurns) => {
    const { store, thread } = await threadOf(["answered"]);

    await expect(store.pruneThreadTurns("default", thread, [{ maxTurns }])).rejects.toThrow(
      new RangeError(
        "limits are one or more of { maxSize: bytes above 0, maxTurns: a whole number from 1 }",
      ),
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

    const { removed } = await store.pruneThreadTurns(
      "default",
      thread,
      [{ maxTurns: 2 }],
      [],
      isIn(["run-t2"], asked),
    );

    expect(removed).toBe(2);
    expect(await tasksOf(store, thread)).toEqual(["t2", "t4", "t5"]);
    expect(asked.toSorted()).toEqual(["run-t1", "run-t2", "run-t3"]);
  });

  it("AC3: a Turn that was pinned goes at the next prune once it is not", async () => {
    const { store, thread } = await threadOf(["answered", "answered", "answered", "answered"]);
    const pinned = ["run-t1"];

    await store.pruneThreadTurns("default", thread, [{ maxTurns: 1 }], [], isIn(pinned));
    expect(await tasksOf(store, thread)).toEqual(["t1", "t4"]);
    pinned.length = 0;
    const { removed } = await store.pruneThreadTurns(
      "default",
      thread,
      [{ maxTurns: 1 }],
      [],
      isIn(pinned),
    );

    expect(removed).toBe(1);
    expect(await tasksOf(store, thread)).toEqual(["t4"]);
  });

  it("AC3: nobody is asked when the window removes nothing, and a Turn of no run is removed unasked", async () => {
    const store = createSqliteTurnStore(":memory:", () => new Date());
    const thread = await store.createThread({ workflow: "b", tenantId: "default" });
    await store.append({ ...turn(thread, "t1"), runId: null });
    await store.append(turn(thread, "t2"));
    const asked: string[] = [];

    expect(
      await store.pruneThreadTurns("default", thread, [{ maxTurns: 2 }], [], isIn([], asked)),
    ).toEqual({ removed: 0, unsummarised: 0 });
    const { removed } = await store.pruneThreadTurns(
      "default",
      thread,
      [{ maxTurns: 1 }],
      [],
      isIn([], asked),
    );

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

    const { removed } = await store.pruneThreadTurns(
      "default",
      thread,
      [{ maxTurns: 2 }],
      [],
      isIn(pinned),
    );

    expect(removed).toBe(1_101 - pinned.length);
    expect((await tasksOf(store, thread)).toSorted()).toEqual(
      ["t1000", "t1100", "t1102", "t1103", "t3", "t500", "t501"].toSorted(),
    );
  });
});

type Store = Awaited<ReturnType<typeof threadOf>>["store"];

/** The store's SQLite handle, which the SQLite turn store these tests run on always gives. */
function onDatabaseOf<T>(store: Store, work: (database: DatabaseSync) => T): T {
  if (store.onDatabase === undefined) throw new Error("the turn store has no database handle");
  return store.onDatabase(work);
}

/** Writes a pause answer of `run` straight into the store's table, the record's content being no concern of a prune. */
const answered = (store: Store, run: string, step = "s1", tenant = "default"): void => {
  onDatabaseOf(store, (db) => {
    db.prepare(
      `INSERT INTO pause_answers (tenant_id, root_execution_id, step_key, asked_at, record) VALUES (?, ?, ?, ?, ?)`,
    ).run(tenant, run, step, "2026-01-01T00:00:00.000Z", "{}");
  });
};

const answersOf = (store: Store): string[] =>
  onDatabaseOf(store, (db) =>
    db
      .prepare(
        "SELECT tenant_id || '/' || root_execution_id || '/' || step_key AS k FROM pause_answers ORDER BY 1",
      )
      .all()
      .map((row) => String((row as { k: unknown }).k)),
  );

describe("#1689: the pause answers of a pruned Turn's run", () => {
  it("go with the Turn, every step of the run; the answers of the Turns that stay and of other tenants stay", async () => {
    const { store, thread } = await threadOf(["answered", "answered", "answered"]);
    for (const run of ["run-t1", "run-t2", "run-t3"]) {
      answered(store, run, "s1");
      answered(store, run, "s2");
    }
    answered(store, "run-t1", "s1", "acme");

    expect(await store.pruneThreadTurns("default", thread, [{ maxTurns: 1 }])).toEqual({
      removed: 2,
      unsummarised: 0,
    });

    expect(answersOf(store)).toEqual(["acme/run-t1/s1", "default/run-t3/s1", "default/run-t3/s2"]);
  });

  it("stay for a pinned Turn, a Turn that is not ended and a Turn that cannot go yet", async () => {
    const { store, thread } = await threadOf(["running", "answered", "answered", "answered"]);
    for (const run of ["run-t1", "run-t2", "run-t3", "run-t4"]) answered(store, run);

    const { removed } = await store.pruneThreadTurns(
      "default",
      thread,
      [{ maxTurns: 1 }],
      [],
      (tree) => Promise.resolve(tree.rootExecutionId === "run-t2"),
    );

    expect(removed).toBe(1);
    expect(answersOf(store)).toEqual([
      "default/run-t1/s1",
      "default/run-t2/s1",
      "default/run-t4/s1",
    ]);
  });

  it("stay while another Turn of the same run does; a Turn of no run has none to remove", async () => {
    const store = createSqliteTurnStore(":memory:", () => new Date());
    const thread = await store.createThread({ workflow: "b", tenantId: "default" });
    const other = await store.createThread({ workflow: "b", tenantId: "default" });
    await store.append(turn(thread, "t1"));
    await store.append({ ...turn(thread, "t2"), runId: null });
    await store.append(turn(thread, "t3"));
    // the run of t1 has a second Turn on another thread: its answers are still read
    await store.append({ ...turn(other, "t1-again"), runId: "run-t1" });
    for (const run of ["run-t1", "run-t3"]) answered(store, run);

    expect(await store.pruneThreadTurns("default", thread, [{ maxTurns: 1 }])).toEqual({
      removed: 2,
      unsummarised: 0,
    });

    expect(answersOf(store)).toEqual(["default/run-t1/s1", "default/run-t3/s1"]);
  });

  it("a Turn that is removed with its answers in one step: an answers table that fails leaves the Turn where it was", async () => {
    const { store, thread } = await threadOf(["answered", "answered"]);
    onDatabaseOf(store, (db) => {
      db.exec("DROP TABLE pause_answers");
    });

    await expect(store.pruneThreadTurns("default", thread, [{ maxTurns: 1 }])).rejects.toThrow(
      /pause_answers/,
    );

    expect(await tasksOf(store, thread)).toEqual(["t1", "t2"]);
    // no transaction was left open: the store still answers
    expect(onDatabaseOf(store, (db) => db.isTransaction)).toBe(false);
  });
});

/** A clock a test moves: one minute a step. */
const MINUTE = 60_000;

/**
 * A thread after `runs` runs of two status changes each (a record `running`, then `answered`), a minute apart, through the
 * store's own writes; another thread beside it with a run of its own.
 */
async function ticking(runs: number) {
  let now = Date.parse("2026-12-20T00:00:00.000Z");
  const store = createSqliteTurnStore(":memory:", () => new Date(now));
  const thread = await store.createThread({ workflow: "b", tenantId: "default" });
  const elsewhere = await store.createThread({ workflow: "b", tenantId: "default" });
  const starts: Date[] = [];
  for (let run = 1; run <= runs; run += 1) {
    starts.push(new Date(now));
    const running = await store.append({ ...turn(thread, `r${String(run)}`, "running") });
    now += MINUTE;
    await store.complete(running.id, {
      replyWith: "done",
      status: "answered",
      stopReason: "",
      route: [],
      steps: [],
      costUsd: usd(0),
    });
    now += MINUTE;
    await store.append({ ...turn(elsewhere, `e${String(run)}`, "running") });
  }
  return { store, thread, elsewhere, starts, tick: (): void => void (now += MINUTE) };
}

const seqsOf = async (store: Store, thread: string): Promise<number[]> =>
  (await store.statusHistory({ tenantId: "default", threadId: thread })).map(({ seq }) => seq);

describe("#1689: the status history of a pruned thread", () => {
  it("keeps every transition from the oldest kept Turn's start on, and the one before it: no window of its own", async () => {
    const { store, thread, starts } = await ticking(50);
    const before = await seqsOf(store, thread);
    expect(before).toHaveLength(100);

    await store.pruneThreadTurns("default", thread, [{ maxTurns: 3 }]);

    // the kept Turns are runs 48 to 50: their rows start at seq 95 (run 48's `running`), the one before it is seq 94
    const kept = await seqsOf(store, thread);
    expect(kept).toEqual(before.slice(93));
    const history = await store.statusHistory({ tenantId: "default", threadId: thread });
    const oldest = starts[47];
    if (oldest === undefined) throw new Error("run 48");
    expect(history[0]).toMatchObject({ seq: 94, toStatus: "finished" });
    expect(history[1]?.at.getTime()).toBeGreaterThanOrEqual(oldest.getTime());
    expect(history[0]?.at.getTime()).toBeLessThan(oldest.getTime());
  });

  it("is cut further as fewer Turns are kept, with no constant: one Turn kept, its two rows and the one before", async () => {
    const { store, thread } = await ticking(50);

    await store.pruneThreadTurns("default", thread, [{ maxTurns: 1 }]);

    expect(await seqsOf(store, thread)).toEqual([98, 99, 100]);
  });

  it("goes on from its last row: the next change is the next seq, from the status the last row ended in", async () => {
    const { store, thread, tick } = await ticking(50);
    await store.pruneThreadTurns("default", thread, [{ maxTurns: 1 }]);
    tick();

    await store.append(turn(thread, "next", "running"));

    const history = await store.statusHistory({ tenantId: "default", threadId: thread });
    expect(history.at(-1)).toMatchObject({ seq: 101, fromStatus: "finished", toStatus: "running" });
    expect(history.map(({ seq }) => seq)).toEqual([98, 99, 100, 101]);
  });

  it("an old Turn that stays (paused) keeps its time's rows: the window reaches back to it", async () => {
    let now = Date.parse("2026-12-20T00:00:00.000Z");
    const store = createSqliteTurnStore(":memory:", () => new Date(now));
    const thread = await store.createThread({ workflow: "b", tenantId: "default" });
    await store.append(turn(thread, "stuck", "paused"));
    for (let run = 1; run <= 5; run += 1) {
      now += MINUTE;
      const running = await store.append(turn(thread, `r${String(run)}`, "running"));
      now += MINUTE;
      await store.complete(running.id, {
        replyWith: "done",
        status: "answered",
        stopReason: "",
        route: [],
        steps: [],
        costUsd: usd(0),
      });
    }
    const before = await seqsOf(store, thread);

    expect(await store.pruneThreadTurns("default", thread, [{ maxTurns: 1 }])).toEqual({
      removed: 4,
      unsummarised: 0,
    });

    // the paused Turn is the oldest Turn kept and it started first: no row is older than it, none goes
    expect(await tasksOf(store, thread)).toEqual(["stuck", "r5"]);
    expect(await seqsOf(store, thread)).toEqual(before);
  });

  it("is not touched when nothing is older than the oldest kept Turn, and a thread with no Turns or no history is no matter", async () => {
    const { store, thread, elsewhere } = await ticking(3);

    expect(await store.pruneThreadTurns("default", thread, [{ maxTurns: 10 }])).toEqual({
      removed: 0,
      unsummarised: 0,
    });
    expect(await seqsOf(store, thread)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(await seqsOf(store, elsewhere)).toHaveLength(1);
    const empty = await store.createThread({ workflow: "b", tenantId: "default" });
    expect(await store.pruneThreadTurns("default", empty, [{ maxTurns: 1 }])).toEqual({
      removed: 0,
      unsummarised: 0,
    });
    expect(await seqsOf(store, empty)).toEqual([]);
  });

  it("another thread's history is never cut by this one's prune", async () => {
    const { store, thread, elsewhere } = await ticking(20);
    await store.append({ ...turn(elsewhere, "more", "answered") });
    const before = await seqsOf(store, elsewhere);

    await store.pruneThreadTurns("default", thread, [{ maxTurns: 1 }]);

    expect(before.length).toBeGreaterThan(1);
    expect(await seqsOf(store, elsewhere)).toEqual(before);
  });
});

describe("#1689: removing a Turn and its answers is one step", () => {
  it("a Turn that moved to a live status since the look is not removed, and its answers stay with it", async () => {
    const { store, thread } = await threadOf(["answered", "answered", "answered"]);
    answered(store, "run-t1");
    answered(store, "run-t2");
    // the first Turn is running again when the prune reaches it: the delete matches nothing
    onDatabaseOf(store, (db) => {
      db.prepare("UPDATE terns SET status = 'running' WHERE run_id = 'run-t1'").run();
    });

    expect(await store.pruneThreadTurns("default", thread, [{ maxTurns: 1 }])).toEqual({
      removed: 1,
      unsummarised: 0,
    });

    expect(answersOf(store)).toEqual(["default/run-t1/s1"]);
    expect(await tasksOf(store, thread)).toEqual(["t1", "t3"]);
  });

  it("a failure in the step ends its transaction with the failure's own error, and the Turn stays", async () => {
    const { store, thread } = await threadOf(["answered", "answered"]);
    const { db } = onDatabaseOf(store, (database) => ({ db: database }));
    // a statement that fails after SQLite already ended the transaction (as an interrupted or a full database does)
    const failing = new Proxy(db, {
      get: (target, key) => {
        if (key === "prepare")
          return (sql: string) =>
            sql.startsWith("DELETE FROM terns")
              ? {
                  run: () => {
                    target.exec("ROLLBACK");
                    throw new Error("the database ended the transaction");
                  },
                }
              : target.prepare(sql);
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === "function" ? (value as () => unknown).bind(target) : value;
      },
    });

    await expect(
      pruneMethods(failing, memoryStatusLog(new Map())).pruneThreadTurns("default", thread, [
        { maxTurns: 1 },
      ]),
    ).rejects.toThrow("the database ended the transaction");

    expect(await tasksOf(store, thread)).toEqual(["t1", "t2"]);
    expect(db.isTransaction).toBe(false);
  });
});

describe("#1609: the summaries in a prune", () => {
  /** A thread of three answered turns with `count` summaries of `memory`, the newest last. */
  async function summarised(memory: string, count: number, text = "so far") {
    const { store, thread, turns } = await threadOf(["answered", "answered", "answered"]);
    for (let at = 0; at < count; at += 1) {
      const covered = turns[Math.min(at, turns.length - 1)];
      if (covered === undefined) throw new Error("turns");
      await store.addSummary({
        ...{ tenantId: "default", threadId: thread, workflow: "b", memory, costUsd: usd(0) },
        ...{
          fromTurnId: covered.id,
          toTurnId: covered.id,
          turns: 1,
          text: `${text} ${String(at)}`,
        },
      });
    }
    const kept = async (): Promise<string[]> =>
      (await store.latestSummaries("default", thread, memory, 9)).map((one) => one.text).sort();
    return { store, thread, kept };
  }
  const ALL = [{ maxTurns: 9 }];

  it("those of a memory no compaction writes any more go", async () => {
    const { store, thread, kept } = await summarised("dropped", 2);

    await store.pruneThreadTurns("default", thread, ALL, [{ memory: "other", summaries: 1 }]);

    expect(await kept()).toEqual([]);
  });

  it("of a compaction the newest its readers see stay, one at least", async () => {
    const { store, thread, kept } = await summarised("queue", 3);

    await store.pruneThreadTurns("default", thread, ALL, [{ memory: "queue", summaries: 2 }]);
    expect(await kept()).toEqual(["so far 1", "so far 2"]);
    await store.pruneThreadTurns("default", thread, ALL, [{ memory: "queue", summaries: 0 }]);
    expect(await kept()).toEqual(["so far 2"]);
  });

  it("take their part of the size", async () => {
    const { store, thread } = await summarised("queue", 3, "x".repeat(5_000));
    const limits = [{ maxSize: bytes(5_030) }];

    const pruned = await store.pruneThreadTurns("default", thread, limits, [
      { memory: "queue", summaries: 1 },
    ]);

    // the three turns alone would fit
    expect(pruned.removed).toBe(2);
    expect(await tasksOf(store, thread)).toEqual(["t3"]);
  });

  it("what is no limit is refused before the store is asked anything", async () => {
    const { store, thread } = await threadOf(["answered"]);
    const served = vi.fn((work: () => unknown) => work());
    const methods = onDatabaseOf(store, (db) =>
      pruneMethods(db, memoryStatusLog(new Map()), served as never),
    );

    await expect(methods.pruneThreadTurns("default", thread, [])).rejects.toThrow(RangeError);
    expect(served).not.toHaveBeenCalled();
  });
});
