/**
 * #1555: the wake-up of a SQLite file's child queue — `PRAGMA data_version` read at a fixed period,
 * the queue read only when it moved. The looks are driven by hand here (the watch's own wait is a
 * parameter), on two connections of one file: what a second process is to the first.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { systemClock } from "../../../src/infrastructure/clock.js";
import { ExecutionRecordStatus } from "../../../src/infrastructure/execution-record.repository.js";
import { SqliteChildExecutionQueueRepository } from "../../../src/infrastructure/sqlite/sqlite-child-execution-queue.repository.js";
import {
  QUEUE_WATCH_EVERY,
  SqliteQueueWatch,
  type WatchClock,
} from "../../../src/infrastructure/sqlite/sqlite-child-queue-watch.js";
import type { SqliteConnection } from "../../../src/infrastructure/sqlite/sqlite-connection.js";
import { queuedChild } from "../../../src/testing/contracts/queued-child.js";
import { ms } from "../../../src/units/index.js";
import { applicationOn, connectionTo, temporarySqlitePath } from "../contracts/store-kinds.js";

const watches: SqliteQueueWatch[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const watch of watches.splice(0)) await watch.close();
});

/** The waits of a watch, released by hand: `tick()` ends the pending one and lets one look finish. */
function hand() {
  let release: (() => void) | undefined;
  const delays: number[] = [];
  const sleep: WatchClock["sleep"] = (delay, signal) =>
    new Promise<void>((resolve) => {
      delays.push(delay);
      release = resolve;
      signal?.addEventListener("abort", () => {
        resolve();
      });
    });
  return {
    sleep,
    delays,
    async tick(): Promise<void> {
      const waits = delays.length;
      this.release();
      // the look is done once the watch waits again
      await vi.waitFor(() => {
        expect(delays.length).toBe(waits + 1);
      });
    },
    /** Ends the pending wait, and nothing more. */
    release(): void {
      const ended = release;
      release = undefined;
      ended?.();
    },
  };
}

/** Two connections of one new file, a queue on each, and a watch on the first one. */
function twoOn(every?: ReturnType<typeof ms>) {
  const path = temporarySqlitePath();
  const [mine, other] = [connectionTo(path), connectionTo(path)];
  const queues = [mine, other].map(
    (connection, index) =>
      new SqliteChildExecutionQueueRepository(
        connection,
        systemClock,
        applicationOn(path, `instance-${String(index + 1)}`),
      ),
  ) as [SqliteChildExecutionQueueRepository, SqliteChildExecutionQueueRepository];
  const waits = hand();
  const onQueued = vi.fn();
  const watchNow = (connection: SqliteConnection = mine): SqliteQueueWatch => {
    const watch = new SqliteQueueWatch(connection, onQueued, every, waits);
    watches.push(watch);
    return watch;
  };
  return { mine, other, queues, waits, onQueued, watchNow };
}

describe("#1555: SqliteQueueWatch", () => {
  it("wakes when another connection queues a child — each time, and only then", async () => {
    const { queues, waits, onQueued, watchNow } = twoOn();
    watchNow();

    await queues[1].saveIfAbsent(queuedChild("c-1"));
    await waits.tick();
    expect(onQueued).toHaveBeenCalledTimes(1);

    await waits.tick(); // nothing moved since
    expect(onQueued).toHaveBeenCalledTimes(1);

    await queues[1].saveIfAbsent(queuedChild("c-2"));
    await waits.tick();
    expect(onQueued).toHaveBeenCalledTimes(2);
  });

  it("wakes for a child queued again after it rested", async () => {
    const { queues, waits, onQueued, watchNow } = twoOn();
    await queues[1].saveIfAbsent(queuedChild("c-1"));
    await queues[1].claimFirstByStatusQueuedOrderByDepthDesc();
    await queues[1].completeByTenantIdAndExecutionId("default", "c-1", {
      status: ExecutionRecordStatus.Paused,
    });
    watchNow();

    await queues[1].saveIfAbsent(queuedChild("c-1", { run: '{"resume":{}}' }));
    await waits.tick();

    expect(onQueued).toHaveBeenCalledTimes(1);
  });

  it("does not wake for what its own connection commits: the in-process hint is the claimers'", async () => {
    const { queues, waits, onQueued, watchNow } = twoOn();
    watchNow();

    await queues[0].saveIfAbsent(queuedChild("c-1"));
    await waits.tick();

    expect(onQueued).not.toHaveBeenCalled();
  });

  it("does not wake for a child queued before it opened: the claimers' first look is after it", async () => {
    const { queues, waits, onQueued, watchNow } = twoOn();
    await queues[1].saveIfAbsent(queuedChild("c-1"));
    watchNow();

    await waits.tick();

    expect(onQueued).not.toHaveBeenCalled();
  });

  it("wakes for a commit between its opening and its first look", async () => {
    const { queues, waits, onQueued, watchNow } = twoOn();
    watchNow();
    await queues[1].saveIfAbsent(queuedChild("c-1"));

    await waits.tick();

    expect(onQueued).toHaveBeenCalledTimes(1);
  });

  it("does not wake for a commit that queues nothing, and still sees the next one that does", async () => {
    const { other, queues, waits, onQueued, watchNow } = twoOn();
    watchNow();

    other.database.exec("CREATE TABLE IF NOT EXISTS elsewhere (x INTEGER)");
    await waits.tick();
    expect(onQueued).not.toHaveBeenCalled();

    await queues[1].saveIfAbsent(queuedChild("c-1"));
    await waits.tick();
    expect(onQueued).toHaveBeenCalledTimes(1);
  });

  it("does not wake for a child another instance already claimed", async () => {
    const { queues, waits, onQueued, watchNow } = twoOn();
    watchNow();

    await queues[1].saveIfAbsent(queuedChild("c-1"));
    await queues[1].claimFirstByStatusQueuedOrderByDepthDesc();
    await waits.tick();

    expect(onQueued).not.toHaveBeenCalled();
  });

  it("a look that fails wakes nobody, ends nothing, and is made again: the commit is not forgotten", async () => {
    const { mine, queues, waits, onQueued, watchNow } = twoOn();
    watchNow();
    await queues[1].saveIfAbsent(queuedChild("c-1"));
    vi.spyOn(mine, "serve").mockRejectedValueOnce(new Error("the file stayed locked"));

    await waits.tick();
    expect(onQueued).not.toHaveBeenCalled();

    await waits.tick();
    expect(onQueued).toHaveBeenCalledTimes(1);
  });

  it("a queue read that fails after the version was read does not remember the version", async () => {
    const { mine, queues, waits, onQueued, watchNow } = twoOn();
    watchNow();
    await queues[1].saveIfAbsent(queuedChild("c-1"));
    const prepare = mine.database.prepare.bind(mine.database);
    let failing = true;
    vi.spyOn(mine.database, "prepare").mockImplementation((sql: string) => {
      if (failing && sql.includes("child_execution_queue")) {
        failing = false;
        throw new Error("the queue could not be read");
      }
      return prepare(sql);
    });

    await waits.tick();
    expect(onQueued).not.toHaveBeenCalled();

    await waits.tick();
    expect(onQueued).toHaveBeenCalledTimes(1);
  });

  it("waits the period between looks, the default being QUEUE_WATCH_EVERY, 100 ms", async () => {
    expect(QUEUE_WATCH_EVERY).toBe(100);
    const [{ watchNow, waits }, { watchNow: slow, waits: slowWaits }] = [twoOn(), twoOn(ms(7))];
    watchNow();
    slow();
    await waits.tick();
    await slowWaits.tick();

    expect(waits.delays).toEqual([QUEUE_WATCH_EVERY, QUEUE_WATCH_EVERY]);
    expect(slowWaits.delays).toEqual([7, 7]);
  });

  it("waits on the host's clock by default, and cancels the wait when it closes", async () => {
    const sleep = vi.spyOn(systemClock, "sleep");
    const { mine, onQueued } = twoOn();
    const watch = new SqliteQueueWatch(mine, onQueued);
    watches.push(watch);
    const [delay, signal] = sleep.mock.calls[0] ?? [];
    expect(delay).toBe(QUEUE_WATCH_EVERY);
    expect(signal?.aborted).toBe(false);

    await watch.close();

    expect(signal?.aborted).toBe(true);
  });

  it("looks no more once closed, whenever it is closed; closing twice is closing", async () => {
    const { mine, waits, onQueued, watchNow } = twoOn();
    const watch = watchNow();
    const serve = vi.spyOn(mine, "serve");
    await waits.tick();
    expect(serve).toHaveBeenCalledTimes(1);

    await watch.close();
    await watch.close();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(serve).toHaveBeenCalledTimes(1);
    expect(onQueued).not.toHaveBeenCalled();
  });

  it("a wait that ends as the watch closes does not look", async () => {
    const { mine, waits, watchNow } = twoOn();
    const watch = watchNow();
    const serve = vi.spyOn(mine, "serve");

    const closing = watch.close();
    await closing;

    expect(serve).not.toHaveBeenCalled();
    expect(waits.delays).toHaveLength(1);
  });

  it("ends with its connection: nothing to look at is no loop", async () => {
    const { mine, waits, watchNow } = twoOn();
    const watch = watchNow();

    mine.onDestroy();
    waits.release();
    // the look that finds the file closed ends the loop: it does not wait again, and is not closed yet
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(waits.delays).toHaveLength(1);

    await watch.close(); // the loop is over: closing has nothing to wait for
    expect(waits.delays).toHaveLength(1);
  });
});

describe("#1555: SqliteChildExecutionQueueRepository.watchQueued", () => {
  it("wakes on the real clock, once per commit — the other process's, not an idle file's", async () => {
    const { queues } = twoOn();
    const onQueued = vi.fn();
    const watch = await queues[0].watchQueued(onQueued);
    try {
      await queues[1].saveIfAbsent(queuedChild("c-1"));
      await vi.waitFor(
        () => {
          expect(onQueued).toHaveBeenCalledTimes(1);
        },
        { timeout: 5000 },
      );

      // an idle file, a few periods on: the version has not moved, nothing is woken again
      await new Promise((resolve) => setTimeout(resolve, 350));
      expect(onQueued).toHaveBeenCalledTimes(1);
    } finally {
      await watch.close();
    }
  }, 15_000);

  it("what a wake-up starts is no continuation of the gated open: its statements are not refused (#1555, the faults suite)", async () => {
    const { mine, queues } = twoOn();
    const woken: unknown[] = [];
    // as a claimer's look runs: a statement of its own, outside any served group, after the wake-up
    const watch = await queues[0].watchQueued(() => {
      void Promise.resolve().then(() => {
        woken.push(mine.database.prepare("SELECT 1 AS one").get());
      });
    });
    try {
      await queues[1].saveIfAbsent(queuedChild("c-1"));
      await vi.waitFor(
        () => {
          expect(woken).toEqual([{ one: 1 }]);
        },
        { timeout: 5000 },
      );
    } finally {
      await watch.close();
    }
  }, 15_000);

  it("on an in-memory database has nobody to wake it and polls nothing", async () => {
    const connection = connectionTo(":memory:");
    const queue = new SqliteChildExecutionQueueRepository(
      connection,
      systemClock,
      applicationOn(":memory:"),
    );
    const serve = vi.spyOn(connection, "serve");
    const watch = await queue.watchQueued(vi.fn());
    expect(serve).toHaveBeenCalledTimes(1); // the open

    await new Promise((resolve) => setTimeout(resolve, 250));
    const closed = watch.close();

    expect(closed).toBeInstanceOf(Promise);
    await closed;
    expect(serve).toHaveBeenCalledTimes(1); // and no look after it
  });

  it("a watch that cannot read the file does not open: the claimers warn and try again at the sweep", async () => {
    const { mine, queues } = twoOn();
    mine.onDestroy();

    await expect(queues[0].watchQueued(vi.fn())).rejects.toThrow();
  });
});
