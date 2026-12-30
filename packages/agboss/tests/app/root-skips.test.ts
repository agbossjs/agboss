/**
 * #1689: what a root worker's look tells of the roots it passed over for a codec it cannot read — the log entry's code, its
 * words and its attributes, and nothing for a store that cannot say or a look that skipped none. And what it tells of roots its
 * build may not start, which would otherwise wait without a word.
 */
import { describe, expect, it, vi } from "vitest";
import { claimedByLook } from "../../src/app/remote/root-claim-look.js";
import {
  BlockedRoots,
  NONE_SKIPPED,
  SKIPS_PER_LOOK,
  SkipsTold,
  skipsLogged,
  type SkippedRoots,
} from "../../src/app/remote/root-skips.js";
import { passedOverSql } from "../../src/infrastructure/sqlite/sqlite-root-queue-skips.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";
import type { QueuedRootExecution } from "../../src/infrastructure/root-execution-queue.repository.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { queuedRoot } from "../../src/testing/contracts/queued-root.js";
import { minutes, ms } from "../../src/units/index.js";

const NOW = new Date("2026-01-05T09:00:10Z");
const CODECS = { known: ["zstd"], giveUpBefore: new Date("2026-01-05T08:50:00Z") };

const row = (id: string, over: Partial<QueuedRootExecution> = {}): QueuedRootExecution => ({
  tenantId: "acme",
  executionId: id,
  threadId: "t-9",
  workflow: "wf",
  start: "s",
  status: ExecutionRecordStatus.Queued,
  payload: "{}",
  tenantWeight: 1,
  queuedAt: new Date("2026-01-05T09:00:00Z"),
  payloadCodec: "foreign-1",
  ...over,
});

function rig(answer: { count: number; rows: QueuedRootExecution[] } | undefined) {
  const warn = vi.fn();
  const codecBlocked = vi.fn(() => Promise.resolve(answer));
  const queue = answer === undefined ? {} : { codecBlocked };
  return {
    warn,
    codecBlocked,
    parts: {
      queue,
      clock: { now: () => NOW },
      log: { info: vi.fn(), warn, error: vi.fn() },
    } as never,
  };
}

describe("#1689: skipsLogged", () => {
  it("tells each unread root: the code, its words naming root, codec and thread, and its attributes", async () => {
    const made = rig({
      count: 3,
      rows: [row("r-1"), row("r-2", { threadId: "t-8", payloadCodec: "other" })],
    });

    // the count is every root passed over, the ones behind an unread one too
    await expect(skipsLogged(made.parts, CODECS)).resolves.toEqual({
      count: 3,
      unreadSince: [row("r-1").queuedAt.getTime(), row("r-2").queuedAt.getTime()],
    });

    expect(made.codecBlocked).toHaveBeenCalledWith(CODECS, SKIPS_PER_LOOK);
    expect(made.warn).toHaveBeenCalledTimes(2);
    expect(made.warn).toHaveBeenNthCalledWith(
      1,
      "root-queue.codec-skipped",
      'root r-1 is left to a worker that reads codec "foreign-1": this one has no decoder for it (later roots of thread t-9 wait behind it)',
      {
        executionId: "r-1",
        tenantId: "acme",
        attributes: { codec: "foreign-1", threadId: "t-9", waitedMs: 10_000, skipped: 3 },
      },
    );
    expect(made.warn).toHaveBeenNthCalledWith(
      2,
      "root-queue.codec-skipped",
      expect.stringContaining('codec "other"'),
      expect.objectContaining({ executionId: "r-2" }),
    );
  });

  it("a row with no codec id in it is told as unknown, not as undefined", async () => {
    const made = rig({ count: 1, rows: [row("r-1", { payloadCodec: undefined })] });

    await skipsLogged(made.parts, CODECS);

    expect(made.warn.mock.calls[0]?.[1]).toContain('codec "?"');
    expect(made.warn.mock.calls[0]?.[2]).toMatchObject({ attributes: { codec: "" } });
  });

  it("tells nothing when the store has no `codecBlocked`, and nothing when it says no root was skipped", async () => {
    const none = rig(undefined);
    await expect(skipsLogged(none.parts, CODECS)).resolves.toEqual(NONE_SKIPPED);
    expect(none.warn).not.toHaveBeenCalled();

    // a count of none stands over rows the store names: nothing was skipped
    const zero = rig({ count: 0, rows: [row("r-1")] });
    await expect(skipsLogged(zero.parts, CODECS)).resolves.toEqual(NONE_SKIPPED);
    expect(zero.warn).not.toHaveBeenCalled();
  });

  it("tells a root once across looks, and again after a look that skipped none", async () => {
    const made = rig({ count: 1, rows: [row("r-1")] });
    const told = new SkipsTold();

    await skipsLogged(made.parts, CODECS, told);
    await skipsLogged(made.parts, CODECS, told);
    expect(made.warn).toHaveBeenCalledTimes(1);

    made.codecBlocked.mockResolvedValueOnce({ count: 0, rows: [] });
    await skipsLogged(made.parts, CODECS, told);
    await skipsLogged(made.parts, CODECS, told);
    expect(made.warn).toHaveBeenCalledTimes(2);
  });

  it("tells the count again when it doubled behind the same first roots, and not at a smaller growth", async () => {
    const rows = [row("r-1")];
    const made = rig({ count: 10, rows });
    const told = new SkipsTold();
    const look = async (count: number): Promise<number> => {
      made.codecBlocked.mockResolvedValueOnce({ count, rows });
      await skipsLogged(made.parts, CODECS, told);
      return made.warn.mock.calls.length;
    };

    expect(await look(10)).toBe(1);
    expect(await look(19)).toBe(1);
    expect(await look(20)).toBe(2);
    expect(made.warn).toHaveBeenLastCalledWith(
      "root-queue.codec-skipped-count",
      "20 roots are left to workers that read their codec: this one has no decoder for them (10 when last told)",
      { attributes: { skipped: 20, before: 10 } },
    );
    expect(await look(39)).toBe(2);
    // it went down: a new growth is measured from there
    expect(await look(5)).toBe(2);
    expect(await look(10)).toBe(3);

    // count going down to 0 and back up resets cleanly (told.count === 0 check)
    const freshTold = new SkipsTold();
    made.codecBlocked.mockResolvedValueOnce({ count: 0, rows: [] });
    await skipsLogged(made.parts, CODECS, freshTold);
    expect(made.warn).toHaveBeenCalledTimes(3);
    made.codecBlocked.mockResolvedValueOnce({ count: 5, rows });
    await skipsLogged(made.parts, CODECS, freshTold);
    expect(made.warn).toHaveBeenCalledTimes(4);
    made.codecBlocked.mockResolvedValueOnce({ count: 9, rows });
    await skipsLogged(made.parts, CODECS, freshTold);
    expect(made.warn).toHaveBeenCalledTimes(4);
    made.codecBlocked.mockResolvedValueOnce({ count: 10, rows });
    await skipsLogged(made.parts, CODECS, freshTold);
    expect(made.warn).toHaveBeenCalledTimes(5);

    // store reports skipped count with empty rows while told.count is still 0
    const emptyRowsTold = new SkipsTold();
    const emptyMade = rig({ count: 2, rows: [] });
    await skipsLogged(emptyMade.parts, CODECS, emptyRowsTold);
    expect(emptyMade.warn).not.toHaveBeenCalled();
    expect(emptyRowsTold.count).toBe(2);
  });

  it("NONE_SKIPPED has an empty unreadSince list", () => {
    expect(NONE_SKIPPED).toStrictEqual({ count: 0, unreadSince: [] });
  });

  it("a root that takes the place of a read one is told, with the count of now", async () => {
    const made = rig({ count: 4, rows: [row("r-1")] });
    const told = new SkipsTold();
    await skipsLogged(made.parts, CODECS, told);

    made.codecBlocked.mockResolvedValueOnce({ count: 8, rows: [row("r-2")] });
    await skipsLogged(made.parts, CODECS, told);
    // eight were told with r-2: the same eight say nothing more
    made.codecBlocked.mockResolvedValueOnce({ count: 8, rows: [row("r-2")] });
    await skipsLogged(made.parts, CODECS, told);

    expect(made.warn.mock.calls.map(([code]) => code as string)).toEqual([
      "root-queue.codec-skipped",
      "root-queue.codec-skipped",
    ]);
  });
});

describe("BlockedRoots", () => {
  /** A look on a queue whose counts a test changes. */
  function looks(queued: number, oldestQueuedAt?: Date) {
    const clock = new VirtualClock();
    const warn = vi.fn();
    const counts = {
      queued,
      running: 0,
      parked: 0,
      queuedShadows: 0,
      oldestQueuedAt: oldestQueuedAt ?? clock.now(),
    };
    const countByStatus = vi.fn(() => Promise.resolve(counts));
    const blocked = new BlockedRoots({
      queue: { countByStatus },
      clock,
      log: { info: vi.fn(), warn, error: vi.fn() },
    });
    return { clock, warn, counts, countByStatus, blocked };
  }

  it("tells how many roots its build may not start and how long the oldest has waited, once five minutes have passed", async () => {
    const made = looks(2);
    for (let minute = 0; minute < 5; minute += 1) {
      await made.blocked.look(NONE_SKIPPED);
      await made.clock.advance(minutes(1));
    }
    expect(made.warn).not.toHaveBeenCalled();

    await made.blocked.look(NONE_SKIPPED);

    expect(made.warn.mock.calls).toEqual([
      [
        "root-queue.build-blocked",
        "2 queued roots wait that this build may not start: a newer build queued them, or the build that did left no snapshot this one can continue from — start an instance of the build that queued them, or cancel them",
        { attributes: { blocked: 2, waitedMs: minutes(5) } },
      ],
    ]);
  });

  it("asks the store at most once a minute, and tells again after ten minutes, not a millisecond before", async () => {
    const made = looks(1, new Date("2025-12-31T00:00:00Z"));
    await made.blocked.look(NONE_SKIPPED);
    await made.clock.advance(ms(minutes(1) - 1));
    await made.blocked.look(NONE_SKIPPED);
    expect(made.countByStatus).toHaveBeenCalledTimes(1);
    await made.clock.advance(ms(1));
    await made.blocked.look(NONE_SKIPPED);
    expect(made.warn).toHaveBeenCalledTimes(1);

    await made.clock.advance(ms(minutes(10) - 1));
    await made.blocked.look(NONE_SKIPPED);
    expect(made.countByStatus).toHaveBeenCalledTimes(2);
    await made.clock.advance(ms(1));
    await made.blocked.look(NONE_SKIPPED);
    expect(made.warn).toHaveBeenCalledTimes(2);
  });

  it("tells nothing of a queue that moves: another root is the oldest at each look", async () => {
    const made = looks(3, new Date("2025-12-31T00:00:00Z"));
    await made.blocked.look(NONE_SKIPPED);
    await made.clock.advance(minutes(1));
    made.counts.oldestQueuedAt = new Date("2025-12-31T00:00:01Z");
    await made.blocked.look(NONE_SKIPPED);

    expect(made.warn).not.toHaveBeenCalled();
  });

  it("tells nothing of roots passed over for their codec: those are told of already", async () => {
    const made = looks(2, new Date("2025-12-31T00:00:00Z"));
    await made.blocked.look({ count: 2, unreadSince: [] });
    await made.clock.advance(minutes(1));
    await made.blocked.look({ count: 2, unreadSince: [] });
    expect(made.warn).not.toHaveBeenCalled();

    // one more waits than the codec explains; the first look that sees it only remembers it
    made.counts.queued = 3;
    await made.clock.advance(minutes(1));
    await made.blocked.look({ count: 2, unreadSince: [] });
    expect(made.warn).not.toHaveBeenCalled();
    await made.clock.advance(minutes(1));
    await made.blocked.look({ count: 2, unreadSince: [] });
    expect(made.warn.mock.calls[0]?.[2]).toMatchObject({ attributes: { blocked: 1 } });
  });

  it("does not take the age of an older root passed over for its codec: the others wait since a look first saw them behind it", async () => {
    const unread = new Date("2025-12-31T00:00:00Z");
    const made = looks(2, unread);
    const skipped = { count: 1, unreadSince: [unread.getTime()] };
    for (let minute = 0; minute < 5; minute += 1) {
      await made.blocked.look(skipped);
      await made.clock.advance(minutes(1));
    }
    expect(made.warn).not.toHaveBeenCalled();

    await made.blocked.look(skipped);

    expect(made.warn.mock.calls.map((call) => call[2] as unknown)).toEqual([
      { attributes: { blocked: 1, waitedMs: minutes(5) } },
    ]);
  });

  it("begins that wait anew once no root is blocked behind the unread one", async () => {
    const unread = new Date("2025-12-31T00:00:00Z");
    const made = looks(2, unread);
    const skipped = { count: 1, unreadSince: [unread.getTime()] };
    for (let minute = 0; minute < 9; minute += 1) {
      made.counts.queued = minute === 4 ? 1 : 2;
      await made.blocked.look(skipped);
      await made.clock.advance(minutes(1));
    }

    expect(made.warn).not.toHaveBeenCalled();
  });
});

describe("#1616: a look whose rows a tenant's cap holds", () => {
  const lookWith = async (isCapped: boolean) => {
    const look = vi.fn(() => Promise.resolve());
    const refused = { current: () => [], since: [], behind: () => Promise.resolve(0) };
    const queue = { claimNextQueued: vi.fn(() => Promise.resolve(undefined)) };
    const claimed = vi.fn((_queue: string, claim: () => unknown) => claim());
    const skippedWhileWaiting = vi.fn(() => Promise.resolve(isCapped));
    const parts = {
      queue,
      eligibility: () => Promise.resolve({ buildSequence: 3, entries: [] }),
      fairness: { claimed, skippedWhileWaiting },
      log: { warn: vi.fn() },
    } as never;

    expect(await claimedByLook(parts, { look, told: new SkipsTold() }, refused)).toBeUndefined();

    expect(claimed).toHaveBeenCalledWith("root", expect.any(Function));
    expect(queue.claimNextQueued).toHaveBeenCalledTimes(1);
    expect(skippedWhileWaiting).toHaveBeenCalledExactlyOnceWith("root", queue);
    return look;
  };

  it("tells of no root of another build: those rows wait for a place", async () => {
    expect(await lookWith(true)).not.toHaveBeenCalled();
  });

  it("tells of them when no cap holds the rows", async () => {
    expect(await lookWith(false)).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining(NONE_SKIPPED),
    );
  });
});

describe("#1609: a look that found nothing", () => {
  it("tells of the refused roots beside the ones it cannot read", async () => {
    const look = vi.fn((_skipped: SkippedRoots) => Promise.resolve());
    const behind = vi.fn(() => Promise.resolve(4));
    const unread = queuedRoot("unread", { queuedAt: new Date(5), payloadCodec: "c-1" });
    const parts = {
      queue: {
        claimNextQueued: () => Promise.resolve(undefined),
        codecBlocked: () => Promise.resolve({ count: 3, rows: [unread] }),
      },
      ...{ clock: new VirtualClock(), codec: { knownIds: [], unknownWait: minutes(10) } },
      eligibility: () => Promise.resolve({ buildSequence: 3, entries: [] }),
      log: { warn: vi.fn() },
    } as never;

    await claimedByLook(
      parts,
      { look, told: new SkipsTold() },
      { current: () => [], since: [7], behind },
    );

    const [skipped] = look.mock.calls[0] ?? [];
    expect(skipped).toMatchObject({ count: 4, unreadSince: [5, 7] });
    expect(await skipped?.behind?.(9)).toBe(4);
    expect(behind).toHaveBeenCalledWith(9);
  });
});

describe("BlockedRoots with missing oldestQueuedAt", () => {
  it("handles undefined oldestQueuedAt when blocked > 0", async () => {
    const clock = new VirtualClock();
    const warn = vi.fn();
    const blocked = new BlockedRoots({
      queue: {
        countByStatus: () =>
          Promise.resolve({
            queued: 2,
            running: 0,
            parked: 0,
            queuedShadows: 0,
            oldestQueuedAt: undefined,
          }),
      },
      clock,
      log: { info: vi.fn(), warn, error: vi.fn() },
    });
    const includes = vi.fn(() => true);
    const unreadSince = Object.assign([] as number[], { includes });
    await blocked.look({ count: 0, unreadSince });
    await clock.advance(minutes(5));
    await blocked.look({ count: 0, unreadSince });
    expect(includes).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("#1609: what a claim on a SQLite file passes over", () => {
  it("is no condition at all while there is nothing to pass over", () => {
    expect(passedOverSql({ codecs: undefined, refused: [] }, "q")).toEqual({ sql: "", params: [] });
  });
});
