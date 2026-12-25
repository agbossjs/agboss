/**
 * #941: the expiry look of the pause timers on its own — a page of due pauses read at the clock's
 * now, grouped by their tree's root (a tree with 60 due pauses is one take), each root expired by
 * the workflow its record names; a root with no record or no workflow here is skipped, a root that
 * fails is told and the others go on, a stop ends the look between two roots. Each root's expiry
 * is started, not awaited (#1071), at most `maxConcurrentSteps` at once; a look pages through the
 * due pauses with a keyset cursor, so pauses nobody can move do not hide the ones behind them
 * (#1070, #1072).
 */
import { describe, expect, it, vi } from "vitest";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { PauseStatus } from "../../src/infrastructure/pause-record.js";
import { WakeRefusalKind, WakeRefusalReason } from "../../src/infrastructure/wake-refusals.js";
import { EXPIRY_PAGE, ExpiryLook, expiryLookOf } from "../../src/application/pause-expiry-look.js";

const due = (tenantId: string, rootExecutionId: string, pauseId: string) =>
  ({ tenantId, rootExecutionId, pauseId, expiresAt: new Date(0) }) as never;

function look(
  pauses: readonly unknown[],
  extra: { signal?: AbortSignal; capacity?: { maxConcurrentSteps: number } } = {},
) {
  const find = vi.fn((..._args: unknown[]) => Promise.resolve(pauses));
  const expired: string[] = [];
  const expire = vi.fn(
    (record: { runId: string }, _signal?: unknown, _onTaken?: () => void): Promise<void> => {
      expired.push(record.runId);
      return Promise.resolve();
    },
  );
  const warn = vi.fn();
  const records = {
    findByTenantIdAndRunId: vi.fn((tenantId: string, runId: string) =>
      Promise.resolve(
        runId === "orphan" || runId.startsWith("foreign")
          ? undefined
          : { tenantId, runId, workflow: "desk-workflow" },
      ),
    ),
  };
  const sources = {
    pauses: { findPendingByExpiresAtBefore: find },
    records,
    expiries: new Map([["desk-workflow", expire as never]]),
    clock: { now: () => new Date("2026-01-01T00:00:00.000Z") },
    log: { warn },
    signal: extra.signal ?? new AbortController().signal,
    capacity: extra.capacity,
  };
  const looked = new ExpiryLook(sources as never);
  /** One look, then the expiries it started. */
  const run = async () => {
    await looked.run();
    await looked.settled();
  };
  return { sources: sources as never, find, expire, expired, warn, records, looked, run };
}

describe("#941: the expiry look", () => {
  it("reads a page of due pauses at the clock's now", async () => {
    const { find, run } = look([]);

    await run();

    expect(find).toHaveBeenCalledWith(new Date("2026-01-01T00:00:00.000Z"), EXPIRY_PAGE, undefined);
    expect(EXPIRY_PAGE).toBe(50);
  });

  it("groups the pauses by their root: one expiry per tree, whatever its number of due pauses", async () => {
    const { expired, run } = look([
      due("acme", "root-1", "p-1"),
      due("acme", "root-1", "p-2"),
      due("acme", "root-2", "p-3"),
      due("globex", "root-1", "p-4"),
    ]);

    await run();

    expect(expired).toEqual(["root-1", "root-2", "root-1"]);
  });

  it("a root with no record (another application's tree) or no workflow here is skipped", async () => {
    const { expire, warn, run } = look([due("acme", "orphan", "p-1")]);

    await run();

    expect(expire).not.toHaveBeenCalled();
    // skipped, not failed: nothing is told
    expect(warn).not.toHaveBeenCalled();
  });

  it("a root whose record names a workflow this instance does not run is skipped, not failed", async () => {
    const { expire, warn, records, run } = look([due("acme", "root-1", "p-1")]);
    records.findByTenantIdAndRunId.mockResolvedValue({
      tenantId: "acme",
      runId: "root-1",
      workflow: "another-workflow",
    });

    await run();

    expect(expire).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it("a root that fails is told (pause.expiry-failed, its ids) and the next goes on", async () => {
    const { expire, warn, run } = look([
      due("acme", "root-1", "p-1"),
      due("acme", "root-2", "p-2"),
    ]);
    expire.mockRejectedValueOnce(new Error("the store is down"));

    await run();

    expect(expire).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith("pause.expiry-failed", expect.stringContaining("root-1"), {
      tenantId: "acme",
      executionId: "root-1",
    });
  });

  it("a stop ends the look: no root is started once the signal is aborted", async () => {
    const stop = new AbortController();
    const { expire, run } = look([due("acme", "root-1", "p-1"), due("acme", "root-2", "p-2")], {
      signal: stop.signal,
    });
    stop.abort();

    await run();

    expect(expire).not.toHaveBeenCalled();
  });

  it("a root cut by the stop is not reported as failed: its pause stays pending for the next look", async () => {
    const stop = new AbortController();
    const { expire, warn, run } = look([due("acme", "root-1", "p-1")], { signal: stop.signal });
    expire.mockImplementationOnce(() => {
      stop.abort();
      return Promise.reject(new Error("interrupted"));
    });

    await run();

    expect(warn).not.toHaveBeenCalled();
  });

  it("#1071: the look does not wait for an expiry: it returns while the root's expiry still runs, and `settled` waits for it", async () => {
    const { looked, expire } = look([due("acme", "root-1", "p-1"), due("acme", "root-2", "p-2")]);
    let finish: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => {
      finish = resolve;
    });
    expire.mockImplementation((_record: unknown, _signal: unknown, onTaken?: () => void) => {
      onTaken?.();
      return slow;
    });

    await looked.run();

    // both expiries were started and neither ended: the look came back anyway
    expect(expire).toHaveBeenCalledTimes(2);
    let isSettled = false;
    const settled = looked.settled().then(() => {
      isSettled = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(isSettled).toBe(false);
    finish();
    await settled;
    expect(isSettled).toBe(true);
  });

  it("#1071: a root whose expiry is still running is not started again by the next look", async () => {
    const { looked, expire } = look([due("acme", "root-1", "p-1")]);
    expire.mockImplementation((_record: unknown, _signal: unknown, onTaken?: () => void) => {
      onTaken?.();
      return new Promise<void>(() => undefined);
    });

    await looked.run();
    await looked.run();

    expect(expire).toHaveBeenCalledOnce();
  });

  it("#1071: at most maxConcurrentSteps expiries are in flight; the look goes on from where it stopped", async () => {
    const pauses = [
      due("acme", "root-1", "p-1"),
      due("acme", "root-2", "p-2"),
      due("acme", "root-3", "p-3"),
    ];
    const { looked, find, expired, expire } = look(pauses, { capacity: { maxConcurrentSteps: 2 } });
    const finishers: (() => void)[] = [];
    expire.mockImplementation(
      (record: { runId: string }, _signal: unknown, onTaken?: () => void) =>
        new Promise<void>((resolve) => {
          onTaken?.();
          expired.push(record.runId);
          finishers.push(resolve);
        }),
    );
    // the store pages by keyset: what follows `after`
    find.mockImplementation((...args: unknown[]) => {
      const after = args[2] as { pauseId: string } | undefined;
      const from =
        after === undefined
          ? 0
          : pauses.findIndex((p) => (p as { pauseId: string }).pauseId === after.pauseId) + 1;
      return Promise.resolve(pauses.slice(from));
    });

    await looked.run();
    await new Promise((resolve) => setImmediate(resolve));
    expect(finishers).toHaveLength(2);

    finishers.forEach((finish) => {
      finish();
    });
    await looked.settled();
    await looked.run();
    await new Promise((resolve) => setImmediate(resolve));

    // the third root, which the cap cut, is started by the next look
    expect(expire).toHaveBeenCalledTimes(3);
  });

  it("#1092: roots nobody here can move take no place of the cap: a movable root behind 200 of them is started by the same look", async () => {
    const stuck = Array.from({ length: 200 }, (_, index) => ({
      tenantId: "acme",
      rootExecutionId: `foreign-${String(index)}`,
      pauseId: `s-${String(index).padStart(3, "0")}`,
      expiresAt: new Date("2026-01-01T00:00:00.000Z"),
    }));
    const movable = {
      tenantId: "acme",
      rootExecutionId: "root-1",
      pauseId: "z-1",
      expiresAt: new Date("2026-01-01T00:00:01.000Z"),
    };
    const pauses = [...stuck, movable];
    const { looked, find, expire, records } = look(pauses, { capacity: { maxConcurrentSteps: 4 } });
    find.mockImplementation((...args: unknown[]) => {
      const after = args[2] as { pauseId: string } | undefined;
      const from =
        after === undefined ? 0 : pauses.findIndex((p) => p.pauseId === after.pauseId) + 1;
      return Promise.resolve(pauses.slice(from, from + EXPIRY_PAGE));
    });
    expire.mockImplementation((_record: unknown, _signal: unknown, onTaken?: () => void) => {
      onTaken?.();
      return new Promise<void>(() => undefined);
    });

    await looked.run();

    expect(records.findByTenantIdAndRunId).toHaveBeenCalledTimes(201);
    expect(expire).toHaveBeenCalledOnce();
  });

  it("#1092: a root whose workflow is gone, or whose expiry took nothing, takes no place of the cap either", async () => {
    const pauses = [
      due("acme", "root-1", "p-1"),
      due("acme", "root-2", "p-2"),
      due("acme", "root-3", "p-3"),
      due("acme", "root-4", "p-4"),
    ];
    const { looked, find, expire } = look(pauses, { capacity: { maxConcurrentSteps: 1 } });
    find.mockImplementation((...args: unknown[]) => {
      const after = args[2] as { pauseId: string } | undefined;
      const from =
        after === undefined
          ? 0
          : pauses.findIndex((p) => (p as { pauseId: string }).pauseId === after.pauseId) + 1;
      return Promise.resolve(pauses.slice(from));
    });
    // the first three end with nothing moved (a version nobody here runs, a tree held elsewhere)
    expire.mockImplementation(
      (record: { runId: string }, _signal: unknown, onTaken?: () => void) => {
        if (record.runId !== "root-4") return Promise.resolve();
        onTaken?.();
        return new Promise<void>(() => undefined);
      },
    );

    await looked.run();

    expect(expire).toHaveBeenCalledTimes(4);
  });

  it("#1092: the cap still counts the roots that took a tree: with it full, the look stops before the next root", async () => {
    const pauses = [
      due("acme", "root-1", "p-1"),
      due("acme", "root-2", "p-2"),
      due("acme", "root-3", "p-3"),
    ];
    const { looked, find, expire } = look(pauses, { capacity: { maxConcurrentSteps: 2 } });
    find.mockImplementation((...args: unknown[]) => {
      const after = args[2] as { pauseId: string } | undefined;
      const from =
        after === undefined
          ? 0
          : pauses.findIndex((p) => (p as { pauseId: string }).pauseId === after.pauseId) + 1;
      return Promise.resolve(pauses.slice(from));
    });
    expire.mockImplementation((_record: unknown, _signal: unknown, onTaken?: () => void) => {
      onTaken?.();
      return new Promise<void>(() => undefined);
    });

    await looked.run();

    expect(expire).toHaveBeenCalledTimes(2);
  });

  it("#1070 #1072: a full page of pauses nobody moves does not hide the next page: the look goes on past it with a keyset", async () => {
    const stuck = Array.from(
      { length: EXPIRY_PAGE },
      (_, index) =>
        ({
          tenantId: "acme",
          rootExecutionId: `foreign-${String(index)}`,
          pauseId: `s-${String(index).padStart(3, "0")}`,
          expiresAt: new Date("2026-01-01T00:00:00.000Z"),
        }) as never,
    );
    const movable = {
      tenantId: "acme",
      rootExecutionId: "root-1",
      pauseId: "z-1",
      expiresAt: new Date("2026-01-01T00:00:01.000Z"),
    } as never;
    const { find, expired, run } = look([]);
    find.mockImplementation((...args: unknown[]) => {
      const after = args[2] as { pauseId: string } | undefined;
      return Promise.resolve(after === undefined ? stuck : [movable]);
    });

    await run();

    expect(find).toHaveBeenCalledTimes(2);
    expect(find).toHaveBeenLastCalledWith(expect.any(Date), EXPIRY_PAGE, {
      at: new Date("2026-01-01T00:00:00.000Z"),
      tenantId: "acme",
      pauseId: `s-${String(EXPIRY_PAGE - 1).padStart(3, "0")}`,
    });
    expect(expired).toEqual(["root-1"]);
  });

  it("#1070: the next look starts again from the beginning when the sweep ended", async () => {
    const { find, run } = look([due("acme", "root-1", "p-1")]);

    await run();
    await run();

    expect(find).toHaveBeenNthCalledWith(1, expect.any(Date), EXPIRY_PAGE, undefined);
    expect(find).toHaveBeenNthCalledWith(2, expect.any(Date), EXPIRY_PAGE, undefined);
  });

  it("a page shorter than a full one is the last: the look reads no page after it", async () => {
    const { find, expired, run } = look([]);
    find
      .mockResolvedValueOnce([due("acme", "root-1", "p-1")])
      .mockRejectedValue(new Error("a page after the last one was read"));

    await run();

    expect(find).toHaveBeenCalledOnce();
    expect(expired).toEqual(["root-1"]);
  });

  it("a pause the scan found without a deadline is an invariant broken, told as such", async () => {
    const { run } = look([{ tenantId: "acme", rootExecutionId: "root-1", pauseId: "p-1" }]);

    await expect(run()).rejects.toThrow(
      "unreachable: a pause the expiry scan found has a deadline",
    );
  });

  it("the keyset after a pause is its deadline, tenant and id", async () => {
    const pauses = Array.from(
      { length: EXPIRY_PAGE },
      (_, index) =>
        ({
          tenantId: `tenant-${String(index)}`,
          rootExecutionId: "foreign-root",
          pauseId: `p-${String(index)}`,
          expiresAt: new Date(1000 + index),
        }) as never,
    );
    const { find, run } = look([]);
    find.mockResolvedValueOnce(pauses).mockResolvedValueOnce([]);

    await run();

    expect(find).toHaveBeenLastCalledWith(expect.any(Date), EXPIRY_PAGE, {
      at: new Date(1000 + EXPIRY_PAGE - 1),
      tenantId: `tenant-${String(EXPIRY_PAGE - 1)}`,
      pauseId: `p-${String(EXPIRY_PAGE - 1)}`,
    });
  });
});

describe("#941: the expiry look as a look of the pause timers", () => {
  function timers(extra: { capacity?: { maxConcurrentSteps: number } } = {}) {
    const find = vi.fn((..._args: unknown[]) =>
      Promise.resolve([due("acme", "root-1", "p-1"), due("acme", "root-2", "p-2")]),
    );
    const record = (workflow: string) => ({ tenantId: "acme", runId: "root", workflow });
    const findRecord = vi.fn((_tenantId: string, runId: string) =>
      Promise.resolve(record(runId === "root-1" ? "desk" : "other")),
    );
    const finishers: (() => void)[] = [];
    const deskExpire = vi.fn(
      (_record: unknown, _signal: unknown, onTaken: () => void): Promise<void> =>
        new Promise<void>((resolve) => {
          onTaken();
          finishers.push(resolve);
        }),
    );
    const otherExpire = vi.fn((): Promise<void> => Promise.resolve());
    const warn = vi.fn();
    const controller = new AbortController();
    const infrastructure = {
      pausedExecutions: { findPendingByExpiresAtBefore: find },
      records: { findByTenantIdAndRunId: findRecord },
      clock: { now: () => new Date("2026-02-02T00:00:00.000Z") },
    };
    const timer = expiryLookOf(
      infrastructure as never,
      { warn } as never,
      [
        { deps: { config: { name: "desk" } }, expire: deskExpire as never },
        { deps: { config: { name: "other" } }, expire: otherExpire },
      ],
      controller.signal,
      { capacity: extra.capacity },
    );
    return { timer, find, findRecord, deskExpire, otherExpire, warn, controller, finishers };
  }

  it("is the look named expiry, which reads the infrastructure's due pauses at its clock", async () => {
    const { timer, find, finishers } = timers();

    await timer.run();
    finishers.forEach((finish) => {
      finish();
    });
    await timer.settled?.();

    expect(timer.name).toBe("expiry");
    expect(find).toHaveBeenCalledWith(new Date("2026-02-02T00:00:00.000Z"), EXPIRY_PAGE, undefined);
  });

  it("expires each root by the workflow its record names, under the instance's signal", async () => {
    const { timer, findRecord, deskExpire, otherExpire, controller, finishers } = timers();

    await timer.run();
    finishers.forEach((finish) => {
      finish();
    });
    await timer.settled?.();

    expect(findRecord).toHaveBeenCalledWith("acme", "root-1");
    expect(deskExpire).toHaveBeenCalledExactlyOnceWith(
      { tenantId: "acme", runId: "root", workflow: "desk" },
      controller.signal,
      expect.any(Function),
    );
    expect(otherExpire).toHaveBeenCalledOnce();
  });

  it("settled waits for the expiries in flight", async () => {
    const { timer, finishers } = timers();
    await timer.run();
    let settled = false;
    const waiting = timer.settled?.().then(() => {
      settled = true;
    });
    await new Promise((resolve) => setImmediate(resolve));

    expect(settled).toBe(false);
    finishers.forEach((finish) => {
      finish();
    });
    await waiting;

    expect(settled).toBe(true);
  });

  it("passes the capacity on: a full cap cuts the look before the next root", async () => {
    const { timer, otherExpire, finishers } = timers({ capacity: { maxConcurrentSteps: 1 } });

    await timer.run();

    expect(otherExpire).not.toHaveBeenCalled();
    finishers.forEach((finish) => {
      finish();
    });
    await timer.settled?.();
  });

  it("tells a failed expiry through the log it was given", async () => {
    const { timer, deskExpire, warn } = timers();
    deskExpire.mockRejectedValueOnce(new Error("the store is down"));

    await timer.run();
    await timer.settled?.();

    expect(warn).toHaveBeenCalledWith("pause.expiry-failed", expect.stringContaining("root-1"), {
      tenantId: "acme",
      executionId: "root-1",
    });
  });
});

describe("#941: IncompatibleResume and leave handling", () => {
  const now = new Date("2026-01-01T12:00:00.000Z");
  const pauseRow = (
    pauseId: string,
    status: PauseStatus,
    expiresAt: Date | undefined,
    rootExecutionId = "root-1",
  ) => ({ tenantId: "acme", rootExecutionId, pauseId, status, expiresAt });

  function makeLook(options: {
    rows?: readonly ReturnType<typeof pauseRow>[];
    leave?: ReturnType<typeof vi.fn>;
    listError?: Error;
    error: Error;
  }) {
    const { listError } = options;
    const findAllByTenantIdAndRootExecutionId =
      listError === undefined
        ? vi.fn(() => Promise.resolve(options.rows ?? []))
        : vi.fn(() => Promise.reject(listError));
    const warn = vi.fn();
    const looked = new ExpiryLook({
      pauses: {
        findPendingByExpiresAtBefore: vi.fn(() =>
          Promise.resolve([pauseRow("p-1", PauseStatus.Pending, new Date(now.getTime() - 1000))]),
        ),
        findAllByTenantIdAndRootExecutionId,
      },
      records: {
        findByTenantIdAndRunId: vi.fn(() =>
          Promise.resolve({ tenantId: "acme", runId: "root-1", workflow: "desk" }),
        ),
      },
      expiries: new Map([["desk", vi.fn(() => Promise.reject(options.error))]]),
      clock: { now: () => now },
      log: { warn },
      signal: new AbortController().signal,
      ...(options.leave === undefined ? {} : { leave: options.leave }),
    } as never);
    return {
      warn,
      findAllByTenantIdAndRootExecutionId,
      run: async () => {
        await looked.run();
        await looked.settled();
      },
    };
  }

  it("IncompatibleResume leaves only pending due pauses without logging pause.expiry-failed", async () => {
    const leave = vi.fn(() => Promise.resolve());
    const dueExact = pauseRow("p-due", PauseStatus.Pending, now);
    const duePast = pauseRow("p-past", PauseStatus.Pending, new Date(now.getTime() - 1));
    const future = pauseRow("p-future", PauseStatus.Pending, new Date(now.getTime() + 1));
    const noDeadline = pauseRow("p-none", PauseStatus.Pending, undefined);
    const resolved = pauseRow("p-res", PauseStatus.Resolved, new Date(now.getTime() - 1000));
    const { warn, run } = makeLook({
      rows: [dueExact, duePast, future, noDeadline, resolved],
      leave,
      error: new ExecutionError.IncompatibleResume({
        threadId: "t-1",
        executionId: "root-1",
        paused: { workflowVersion: "1.0.0", configHash: "old" },
        current: { workflowVersion: "2.0.0", configHash: "new" },
      }),
    });

    await run();

    expect(warn).not.toHaveBeenCalled();
    expect(leave.mock.calls).toEqual([
      [dueExact, WakeRefusalKind.Expiry, WakeRefusalReason.Incompatible],
      [duePast, WakeRefusalKind.Expiry, WakeRefusalReason.Incompatible],
    ]);
  });

  it("skips listing pauses when leave is absent, and logs pause.expiry-failed when listing throws", async () => {
    const skipped = makeLook({ error: new Error("boom") });
    await skipped.run();
    expect(skipped.findAllByTenantIdAndRootExecutionId).not.toHaveBeenCalled();
    expect(skipped.warn).toHaveBeenCalledWith(
      "pause.expiry-failed",
      expect.stringContaining("root-1"),
      { tenantId: "acme", executionId: "root-1" },
    );

    const leave = vi.fn(() => Promise.resolve());
    const failingList = makeLook({
      leave,
      listError: new Error("list down"),
      error: new ExecutionError.IncompatibleResume({
        threadId: "t-1",
        executionId: "root-1",
        paused: { workflowVersion: "1.0.0", configHash: "old" },
        current: { workflowVersion: "2.0.0", configHash: "new" },
      }),
    });
    await failingList.run();
    expect(leave).not.toHaveBeenCalled();
    expect(failingList.warn).toHaveBeenCalledWith(
      "pause.expiry-failed",
      expect.stringContaining("could not be listed"),
      { tenantId: "acme", executionId: "root-1" },
    );
  });
});
