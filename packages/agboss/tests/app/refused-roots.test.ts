import { describe, expect, it, vi } from "vitest";
import { leaseReleases } from "../../src/app/lease-releases.js";
import { RefusedRoots, type RefusedParts } from "../../src/app/remote/refused-roots.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import { treeKeyOf } from "../../src/infrastructure/in-memory-database.js";
import type {
  QueuedRootExecution,
  QueuedRootsOfThread,
} from "../../src/infrastructure/root-execution-queue.repository.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { WakeRefusalReason } from "../../src/infrastructure/wake-refusals.js";
import { queuedRoot } from "../../src/testing/contracts/queued-root.js";
import { ms, seconds } from "../../src/units/index.js";

/** #1609: what an instance keeps of the queued roots it cannot run: what its claims skip, for how long, and when it is forgotten. */

function rig(over: Partial<RefusedParts> = {}) {
  const clock = new VirtualClock();
  const rows = new Map<string, QueuedRootExecution>();
  const find = vi.fn((_tenantId: string, id: string) => Promise.resolve(rows.get(id)));
  const onLeft = vi.fn(() => Promise.resolve());
  const warn = vi.fn();
  const look = vi.fn();
  const stopped = new AbortController();
  const findOpenByThread = vi.fn((_thread: QueuedRootsOfThread) =>
    Promise.resolve([...rows.values()]),
  );
  const refused = new RefusedRoots(
    {
      queue: {
        findByTenantIdAndExecutionId: find,
        findOpenByThread,
      },
      clock,
      log: { info: vi.fn(), warn, error: vi.fn() },
      onLeft,
      ...over,
    },
    stopped.signal,
    look,
  );
  const lock = (id: string): QueuedRootExecution => {
    const row = queuedRoot(id, { queuedAt: clock.now() });
    rows.set(id, row);
    refused.lock(row);
    return row;
  };
  const refuse = (id: string): QueuedRootExecution => {
    const row = queuedRoot(id, { queuedAt: clock.now() });
    rows.set(id, row);
    refused.refuse(row, "no");
    return row;
  };
  const skipped = (): string[] => refused.current().map((root) => root.executionId);
  return {
    ...{ clock, rows, find, findOpenByThread, onLeft, warn, look, stopped },
    ...{ refused, refuse, lock, skipped },
  };
}

describe("#1609: the roots an instance refused", () => {
  it("a root that still waits is skipped on, and its refusal is told to the wake demand again", async () => {
    const { refused, refuse, skipped, onLeft, warn } = rig();
    const row = refuse("r-1");

    await refused.review();
    await refused.review();

    expect(skipped()).toEqual(["r-1"]);
    expect(onLeft.mock.calls).toEqual([
      [row, WakeRefusalReason.Blocked],
      [row, WakeRefusalReason.Blocked],
    ]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("a root another instance runs is kept, for it may come back, and no refusal is told", async () => {
    const { refused, refuse, rows, skipped, onLeft } = rig();
    rows.set("r-1", { ...refuse("r-1"), status: ExecutionRecordStatus.Running });

    await refused.review();

    expect(skipped()).toEqual(["r-1"]);
    expect(onLeft).not.toHaveBeenCalled();
  });

  it.each([
    ["is gone", undefined],
    ["has ended", { status: ExecutionRecordStatus.Answered }],
    ["is erased", { erased: true }],
    ["was queued anew under its id", { queuedAt: new Date(0) }],
  ] as const)("a root that %s is forgotten", async (_name, change) => {
    const { refused, refuse, rows, skipped } = rig();
    const row = refuse("r-1");
    if (change === undefined) rows.delete("r-1");
    else rows.set("r-1", { ...row, ...change });

    await refused.review();

    expect(skipped()).toEqual([]);
    expect(refused.since).toEqual([]);
  });

  it("one look reads a hundred, the next goes on with the others", async () => {
    const { refused, refuse, find } = rig();
    for (let index = 0; index < 150; index += 1) refuse(`r-${String(index)}`);

    await refused.review();
    expect(find).toHaveBeenCalledTimes(100);
    await refused.review();

    expect(find.mock.calls[100]?.[1]).toBe("r-100");
    expect(new Set(find.mock.calls.map(([, id]) => id)).size).toBe(150);
  });

  it("a store that fails is told and forgets nothing; the next look begins with another root", async () => {
    const { refused, refuse, find, skipped, warn } = rig();
    refuse("r-1");
    refuse("r-2");
    find.mockRejectedValueOnce(new Error("down"));

    await refused.review();

    expect(warn).toHaveBeenLastCalledWith(
      "root-queue.failed",
      "the refused roots could not be looked at: Error: down",
      {},
    );
    expect(skipped().sort()).toEqual(["r-1", "r-2"]);
    await refused.review();
    expect(find.mock.calls[1]?.[1]).toBe("r-2");
  });

  it("a root is skipped for a pause that doubles from a second to four minutes, and told of once", async () => {
    const { clock, refused, refuse, skipped, warn } = rig();
    const row = refuse("r-1");
    for (const pause of [1, 2, 4, 8, 16, 32, 64, 128, 240, 240]) {
      await clock.advance(ms(pause * 1000 - 1));
      expect(skipped()).toEqual(["r-1"]);
      await clock.advance(ms(1));
      expect(skipped()).toEqual([]);
      refused.refuse(row, "no");
    }
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("a pause ends when the root has waited as long as an unknown codec may (#1689)", async () => {
    const { clock, refused, refuse, skipped } = rig({ codec: { unknownWait: seconds(90) } });
    const row = refuse("r-1");
    await clock.advance(seconds(60));
    for (let tries = 0; tries < 9; tries += 1) refused.refuse(row, "no");

    await clock.advance(seconds(29));
    expect(skipped()).toEqual(["r-1"]);
    await clock.advance(seconds(1));

    expect(skipped()).toEqual([]);
  });

  it("the roots due within a second of a look share the next one", async () => {
    const { clock, look, lock, skipped } = rig();
    for (let index = 0; index < 100; index += 1) {
      lock(`r-${String(index)}`);
      await clock.advance(ms(5));
    }
    await clock.advance(ms(500));
    await clock.advance(seconds(1));

    expect(skipped()).toEqual([]);
    expect(look).toHaveBeenCalledTimes(2);
  });

  it("a released lease ends its own root's skip alone, and a root skipped no more leaves no watch", async () => {
    const { clock, look, lock, skipped } = rig();
    lock("r-1");
    lock("r-2");

    leaseReleases.notify(treeKeyOf("default", "r-1"));
    await clock.advance(ms(0));

    expect(skipped()).toEqual(["r-2"]);
    expect(look).toHaveBeenCalledTimes(1);
    await clock.advance(seconds(2));
    expect(skipped()).toEqual([]);
    expect(leaseReleases.watched).toBe(0);
  });

  it("a locked root is no refusal: nothing is told of it, and it is forgotten once it has ended", async () => {
    const { refused, rows, lock, skipped, onLeft } = rig();
    const row = lock("r-1");
    await refused.review();
    expect(skipped()).toEqual(["r-1"]);
    expect(refused.since).toEqual([]);

    rows.set("r-1", { ...row, status: ExecutionRecordStatus.Answered });
    await refused.review();

    expect(skipped()).toEqual([]);
    expect(onLeft).not.toHaveBeenCalled();
  });
});

describe("#1609: the roots behind a refused one", () => {
  const at = (id: string, second: number, over: Partial<QueuedRootExecution> = {}) =>
    queuedRoot(id, { threadId: "t-1", queuedAt: new Date(second * 1000), ...over });

  it("are the queued ones since the first refused one of the thread, whichever was refused first", async () => {
    for (const order of [
      ["first", "later"],
      ["later", "first"],
    ]) {
      const { refused, rows } = rig();
      for (const row of [
        at("before", 1),
        at("first", 2),
        at("same", 2),
        at("later", 3),
        at("runs", 4, { status: ExecutionRecordStatus.Running }),
        at("behind", 5),
      ])
        rows.set(row.executionId, row);
      for (const id of order) refused.refuse(rows.get(id) ?? at(id, 0), "no");

      expect(refused.since.toSorted()).toEqual([2_000, 3_000]);
      // "same" and "behind": the refused ones are counted by themselves
      expect(await refused.behind(9)).toBe(2);
    }
  });

  it("are read thread by thread, and no further than what is asked for", async () => {
    const { refused, rows, findOpenByThread } = rig();
    const threads = ["t-1", "t-2", "t-3"];
    for (const threadId of threads)
      for (const [id, second] of [
        ["refused", 1],
        ["behind", 2],
      ] as const)
        rows.set(`${id}-${threadId}`, at(`${id}-${threadId}`, second, { threadId }));
    findOpenByThread.mockImplementation(({ threadId }) =>
      Promise.resolve([...rows.values()].filter((row) => row.threadId === threadId)),
    );
    for (const threadId of threads)
      refused.refuse(rows.get(`refused-${threadId}`) ?? at("", 0), "no");

    expect(await refused.behind(9)).toBe(3);
    findOpenByThread.mockClear();
    expect(await refused.behind(2)).toBe(2);
    expect(findOpenByThread.mock.calls.map(([thread]) => thread.threadId)).toEqual(["t-1", "t-2"]);
  });
});

describe("#1609: the pauses of the refused roots", () => {
  it("a root queued anew under its id is a new one: told of, and tried a second later", async () => {
    const { clock, refused, refuse, skipped, warn } = rig();
    const row = refuse("r-1");
    refused.refuse(row, "no");
    expect(warn).toHaveBeenCalledTimes(1);

    refused.refuse({ ...row, queuedAt: new Date(0) }, "no");

    expect(warn).toHaveBeenCalledTimes(2);
    await clock.advance(seconds(1));
    expect(skipped()).toEqual([]);
  });

  it("a root that was locked first is told of when it is refused", () => {
    const { refused, lock, warn } = rig();
    const row = lock("r-1");
    expect(warn).not.toHaveBeenCalled();

    refused.refuse(row, "no");

    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("the next look after one is a second later at the soonest", async () => {
    const { clock, look, lock } = rig();
    lock("r-1");
    await clock.advance(ms(100));
    lock("r-2");
    await clock.advance(ms(900));
    expect(look).toHaveBeenCalledTimes(1);

    // the second one is due by now, and waits for the next look
    await clock.advance(ms(100));
    await clock.advance(ms(899));
    expect(look).toHaveBeenCalledTimes(1);
    await clock.advance(ms(1));
    expect(look).toHaveBeenCalledTimes(2);
  });

  it("one wait stands for all, and a pause that ends sooner takes its place without a look", async () => {
    const { clock, look, lock, refused, refuse } = rig();
    const sleep = vi.spyOn(clock, "sleep");
    const row = refuse("r-1");
    refuse("r-2");
    expect(sleep).toHaveBeenCalledTimes(1);
    await clock.advance(seconds(1));
    expect(look).toHaveBeenCalledTimes(1);

    // tried again: two seconds now, and then one of a second beside it
    refused.refuse(row, "no");
    await clock.advance(ms(0));
    lock("r-3");
    await clock.advance(ms(0));
    expect(look).toHaveBeenCalledTimes(1);
    await clock.advance(seconds(1));
    expect(look).toHaveBeenCalledTimes(2);
  });

  it("a pause that is over asks for one look, and no more", async () => {
    const { clock, look, refuse } = rig();
    refuse("r-1");

    await clock.advance(seconds(1));
    await clock.advance(seconds(30));

    expect(look).toHaveBeenCalledTimes(1);
  });

  it("nothing is waited for or looked at once the instance stops", async () => {
    const { clock, look, lock, stopped } = rig();
    const sleep = vi.spyOn(clock, "sleep");
    lock("r-1");

    stopped.abort();
    expect(sleep.mock.calls.map(([, signal]) => signal?.aborted)).toEqual([true]);
    await clock.advance(seconds(5));

    expect(look).not.toHaveBeenCalled();
    expect(leaseReleases.watched).toBe(0);
  });

  it("a root refused anew while it was read is not judged by what was read", async () => {
    const { refused, refuse, find, skipped } = rig();
    const row = refuse("r-1");
    find.mockImplementationOnce(() => {
      refused.refuse(row, "no");
      return Promise.resolve(undefined);
    });

    await refused.review();

    expect(skipped()).toEqual(["r-1"]);
  });
});
