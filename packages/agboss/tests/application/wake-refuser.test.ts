/**
 * #786: what a worker keeps of work it looked at and did not do — for its own build when another may do it, for every build when
 * it failed; bound to the version it looked at; never what a stop cut short, and never at the cost of the work.
 */
import { describe, expect, it, vi } from "vitest";
import type { OwnBuild } from "../../src/app/own-build.js";
import { leaveErasureOf, leavePauseOf, leaveRootOf } from "../../src/application/left-work.js";
import { wakeRefuserOf, type RefusalStore } from "../../src/application/wake-refuser.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import type { ErasureJob } from "../../src/infrastructure/execution-erasure.js";
import type { FrameworkLog } from "../../src/infrastructure/logger.js";
import type { PauseRecord } from "../../src/infrastructure/pause-record.js";
import {
  REFUSED_BY_BUILD,
  REFUSED_BY_FAILURE,
  REFUSED_ERASURE,
} from "../../src/infrastructure/wake-refusal-waits.js";
import { WakeRefusalKind, WakeRefusalReason } from "../../src/infrastructure/wake-refusals.js";
import type { QueuedRootExecution } from "../../src/infrastructure/root-execution-queue.repository.js";
import { minutes } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";

const TREE = { tenantId: "t", rootExecutionId: "root-1" };
const ROOT = { ...TREE, kind: WakeRefusalKind.Root, rowId: "root-1" };
const BUILD = { buildId: "build-own", buildSequence: 3 };
const incompatible = (): Error =>
  Object.assign(asFixture<Error>(Object.create(ExecutionError.IncompatibleResume.prototype)), {
    message: "another build's",
  });

function world(over: Partial<RefusalStore> = {}, ref: typeof BUILD | null = BUILD) {
  const refuseWake = vi.fn(() => Promise.resolve(true));
  const warn = vi.fn((_code: string) => undefined);
  const store: RefusalStore = {
    wakeVersionOf: () => Promise.resolve("7"),
    refuseWake,
    isCancelRequested: () => Promise.resolve(false),
    stopOf: () => Promise.resolve(undefined),
    ...over,
  };
  const own = asFixture<OwnBuild>({ application: "shop", ref: ref ?? undefined });
  const refuser = wakeRefuserOf(store, own, asFixture<FrameworkLog>({ warn }));
  return { refuser, refuseWake, codes: () => warn.mock.calls.map(([code]) => code) };
}

describe("#786: a worker's refusals", () => {
  it("what this build may not do is kept for its own pool, at the version it read before", async () => {
    const { refuser, refuseWake } = world();
    await refuser.leftByBuild(ROOT, "5", WakeRefusalReason.Incompatible);
    expect(refuseWake).toHaveBeenCalledExactlyOnceWith({
      ...{ ...ROOT, application: "shop", version: "5", build: BUILD },
      ...{ reason: WakeRefusalReason.Incompatible, wait: REFUSED_BY_BUILD },
    });
  });

  it("an instance with no build, or a row that is gone, keeps nothing", async () => {
    const buildless = world({}, null);
    await buildless.refuser.leftByBuild(ROOT, "5", WakeRefusalReason.Incompatible);
    expect(buildless.refuseWake).not.toHaveBeenCalled();
    const gone = world({ wakeVersionOf: () => Promise.resolve(undefined) });
    await gone.refuser.failed(ROOT, WakeRefusalReason.Failed);
    expect(gone.refuseWake).not.toHaveBeenCalled();
  });

  it("what failed is kept for every pool; where the attempt's own claim raised the version, the one before goes on", async () => {
    const { refuser, refuseWake } = world();
    const queued = { ...ROOT, kind: WakeRefusalKind.QueuedRoot };
    await refuser.failed(ROOT, WakeRefusalReason.Failed);
    await refuser.failed(queued, WakeRefusalReason.Blocked);
    const of = { application: "shop", version: "7", wait: REFUSED_BY_FAILURE };
    expect(refuseWake.mock.calls).toEqual([
      [{ ...ROOT, ...of, versionBefore: "6", reason: WakeRefusalReason.Failed }],
      [{ ...queued, ...of, versionBefore: undefined, reason: WakeRefusalReason.Blocked }],
    ]);
  });

  it("what this instance lacks a key for is kept for its own pool, and tried again as a failure is", async () => {
    const { refuser, refuseWake } = world();
    await refuser.blockedHere(ROOT);
    expect(refuseWake).toHaveBeenCalledExactlyOnceWith({
      ...{ ...ROOT, application: "shop", version: "7", versionBefore: "6", build: BUILD },
      ...{ reason: WakeRefusalReason.Blocked, wait: REFUSED_BY_FAILURE },
    });
    const buildless = world({}, null);
    await buildless.refuser.blockedHere(ROOT);
    expect(buildless.refuseWake).not.toHaveBeenCalled();
  });

  it("is said once for each piece of work, and only when it was kept", async () => {
    const { refuser, codes } = world();
    await refuser.failed(ROOT, WakeRefusalReason.Failed);
    await refuser.failed(ROOT, WakeRefusalReason.Failed);
    expect(codes()).toEqual(["wake.work-refused"]);
    const moved = world({ refuseWake: () => Promise.resolve(false) });
    await moved.refuser.failed(ROOT, WakeRefusalReason.Failed);
    expect(moved.codes()).toEqual([]);
  });

  it("a store that fails is told: the work stays demand, and the caller goes on", async () => {
    const down = () => Promise.reject(new Error("db down"));
    const unwritten = world({ refuseWake: down });
    await unwritten.refuser.failed(ROOT, WakeRefusalReason.Failed);
    expect(unwritten.codes()).toEqual(["wake.refusal-lost"]);
    const unread = world({ wakeVersionOf: down });
    await unread.refuser.failed(ROOT, WakeRefusalReason.Failed);
    expect(unread.codes()).toEqual(["wake.refusal-lost"]);
    expect(unread.refuseWake).not.toHaveBeenCalled();
  });
});

describe("#786: an attempt at a root", () => {
  const { signal } = new AbortController();

  it("done: its answer, and nothing kept", async () => {
    const { refuser, refuseWake } = world();
    await expect(refuser.attempted(TREE, { signal }, () => Promise.resolve(4))).resolves.toBe(4);
    expect(refuseWake).not.toHaveBeenCalled();
  });

  it("another build's: decided again after the version was read, so the refusal is of that version", async () => {
    const order: string[] = [];
    const { refuser, refuseWake } = world({
      wakeVersionOf: () => {
        order.push("version");
        return Promise.resolve("9");
      },
    });
    const error = incompatible();
    const work = () => {
      order.push("work");
      return Promise.reject(error);
    };
    await expect(refuser.attempted(TREE, { signal }, work)).rejects.toBe(error);
    expect(order).toEqual(["work", "version", "work"]);
    expect(refuseWake).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ version: "9", build: BUILD, kind: WakeRefusalKind.Root }),
    );
  });

  it("another build's at first, done at the second look: nothing kept", async () => {
    const { refuser, refuseWake } = world();
    const work = vi.fn(() => Promise.resolve("done")).mockRejectedValueOnce(incompatible());
    await expect(refuser.attempted(TREE, { signal }, work)).resolves.toBe("done");
    expect(refuseWake).not.toHaveBeenCalled();
  });

  it("cut short by the stop: not refused", async () => {
    const { refuser, refuseWake } = world();
    const work = () => Promise.reject(new Error("cut"));
    const attempt = { signal: AbortSignal.abort() };
    await expect(refuser.attempted(TREE, attempt, work)).rejects.toThrow("cut");
    expect(refuseWake).not.toHaveBeenCalled();
  });

  const cancelled = { isCancelRequested: () => Promise.resolve(true) };
  const unreadable = { isCancelRequested: () => Promise.reject(new Error("db down")) };
  it.each([
    ["that ended", { isEnded: true }, {}, WakeRefusalKind.Ending],
    ["that was cancelled", {}, cancelled, WakeRefusalKind.Ending],
    ["whose marks cannot be read", {}, unreadable, WakeRefusalKind.Root],
    ["at work", {}, {}, WakeRefusalKind.Root],
  ])("failed on a root %s: the kind of work that failed", async (_name, attempt, store, kind) => {
    const { refuser, refuseWake } = world(store);
    const work = () => Promise.reject(new Error("broken"));
    await expect(refuser.attempted(TREE, attempt, work)).rejects.toThrow("broken");
    expect(refuseWake).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ kind, reason: WakeRefusalReason.Failed }),
    );
  });
});

describe("#786: a pause a timer's look left", () => {
  const pause = asFixture<PauseRecord>({ ...TREE, pauseId: "p-1", expiresAt: new Date(1_000) });
  const row = { ...TREE, kind: WakeRefusalKind.Expiry, rowId: "p-1" };

  it("another build's and one unknown here by its instant; a failure for every build; one with no such instant not at all", async () => {
    const refuser = { ...world().refuser, leftByBuild: vi.fn(), failed: vi.fn() };
    const leave = leavePauseOf(asFixture<ReturnType<typeof wakeRefuserOf>>(refuser));
    await leave(pause, WakeRefusalKind.Expiry, WakeRefusalReason.Incompatible);
    await leave(pause, WakeRefusalKind.Expiry, WakeRefusalReason.Failed);
    await leave(pause, WakeRefusalKind.Resend, WakeRefusalReason.Failed);
    const polled = asFixture<PauseRecord>({ ...pause, nextPollAt: new Date(2_000) });
    await leave(polled, WakeRefusalKind.Poll, WakeRefusalReason.Unknown);
    expect(refuser.leftByBuild.mock.calls).toEqual([
      [row, "1000", WakeRefusalReason.Incompatible],
      [{ ...row, kind: WakeRefusalKind.Poll }, "2000", WakeRefusalReason.Unknown],
    ]);
    expect(refuser.failed.mock.calls).toEqual([[row, WakeRefusalReason.Failed]]);
  });
});

describe("#786: a claimed root and an erasure an instance left", () => {
  const { tenantId } = TREE;

  it("a root whose payload it cannot open is its own build's to rest for; one that failed every build's", async () => {
    const { refuser, refuseWake } = world();
    const leave = leaveRootOf(refuser);
    const root = asFixture<QueuedRootExecution>({ tenantId, executionId: "root-1" });
    await leave(root, WakeRefusalReason.Blocked);
    await leave(root, WakeRefusalReason.Failed);
    const row = { ...TREE, kind: WakeRefusalKind.QueuedRoot, rowId: "root-1" };
    const of = { ...row, wait: REFUSED_BY_FAILURE };
    expect(refuseWake.mock.calls).toEqual([
      [expect.objectContaining({ ...of, reason: WakeRefusalReason.Blocked, build: BUILD })],
      [expect.not.objectContaining({ build: BUILD })],
    ]);
  });

  it("an erasure sealed under another key is its own build's; a failed or undrained one every build's, first after 5 minutes", async () => {
    const { refuser, refuseWake } = world();
    const leave = leaveErasureOf(refuser);
    const job = asFixture<ErasureJob>({ jobId: "job-1", selector: { tenantId } });
    await leave(job, { reason: WakeRefusalReason.Blocked, isKeyMissing: true });
    await leave(job, { reason: WakeRefusalReason.Blocked });
    await leave(job, { reason: WakeRefusalReason.Failed });
    const row = { kind: WakeRefusalKind.Erasure, tenantId, rowId: "job-1", rootExecutionId: "" };
    const of = { ...row, application: "shop", version: "7", versionBefore: "6" };
    const wait = REFUSED_ERASURE;
    expect(refuseWake.mock.calls).toEqual([
      [{ ...of, wait, reason: WakeRefusalReason.Blocked, build: BUILD }],
      [{ ...of, wait, reason: WakeRefusalReason.Blocked }],
      [{ ...of, wait, reason: WakeRefusalReason.Failed }],
    ]);
    expect(wait.first).toBe(minutes(5));
  });

  it("handles undefined optional store methods/own, custom wait, NUL warning key, exact 1000 cap, and executionId attribute", async () => {
    const warn = vi.fn();
    const refuseWake = vi.fn(() => Promise.resolve(true));
    const optionalStore = asFixture<RefusalStore>({
      wakeVersionOf: undefined,
      refuseWake: undefined,
      isCancelRequested: () => Promise.resolve(false),
      stopOf: () => Promise.resolve(undefined),
    });
    const noOwn = wakeRefuserOf(optionalStore, undefined, asFixture<FrameworkLog>({ warn }));
    await expect(noOwn.seen(ROOT)).resolves.toBeUndefined();
    await expect(
      noOwn.leftByBuild(ROOT, "1", WakeRefusalReason.Incompatible),
    ).resolves.toBeUndefined();
    await expect(noOwn.blockedHere(ROOT)).resolves.toBeUndefined();
    await expect(noOwn.failed(ROOT, WakeRefusalReason.Failed)).resolves.toBeUndefined();

    // Custom wait is forwarded to refuseWake
    const customWait = { first: minutes(2), most: minutes(10) };
    const customStore: RefusalStore = {
      wakeVersionOf: () => Promise.resolve("3"),
      refuseWake,
      isCancelRequested: () => Promise.resolve(false),
      stopOf: () => Promise.resolve(undefined),
    };
    const custom = wakeRefuserOf(
      customStore,
      asFixture<OwnBuild>({ application: "shop", ref: BUILD }),
      asFixture<FrameworkLog>({ warn }),
    );
    await custom.failed(ROOT, WakeRefusalReason.Failed, customWait);
    expect(refuseWake).toHaveBeenCalledWith(expect.objectContaining({ wait: customWait }));
    expect(warn).toHaveBeenCalledWith(
      "wake.work-refused",
      expect.any(String),
      expect.objectContaining({ executionId: "root-1" }),
    );

    // NUL separator prevents ("ab", "c") and ("a", "bc") from colliding in warned set
    warn.mockClear();
    const nulRefuser = wakeRefuserOf(
      customStore,
      asFixture<OwnBuild>({ application: "shop", ref: BUILD }),
      asFixture<FrameworkLog>({ warn }),
    );
    await nulRefuser.failed(
      { kind: WakeRefusalKind.QueuedRoot, tenantId: "ab", rowId: "c", rootExecutionId: "" },
      WakeRefusalReason.Failed,
    );
    await nulRefuser.failed(
      { kind: WakeRefusalKind.QueuedRoot, tenantId: "a", rowId: "bc", rootExecutionId: "" },
      WakeRefusalReason.Failed,
    );
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0]?.[2]).not.toHaveProperty("executionId");

    // Exact 1000 warning cap: clears on the 1001st distinct key (when size === 1000)
    warn.mockClear();
    const capRefuser = wakeRefuserOf(
      customStore,
      asFixture<OwnBuild>({ application: "shop", ref: BUILD }),
      asFixture<FrameworkLog>({ warn }),
    );
    const keyRow = (i: number) => ({
      kind: WakeRefusalKind.Erasure,
      tenantId: "t",
      rowId: `j-${String(i)}`,
      rootExecutionId: "",
    });
    for (let i = 0; i < 1000; i += 1) await capRefuser.failed(keyRow(i), WakeRefusalReason.Failed);
    expect(warn).toHaveBeenCalledTimes(1000);
    // Still at 1000: row 0 is still remembered, so no new warning
    await capRefuser.failed(keyRow(0), WakeRefusalReason.Failed);
    expect(warn).toHaveBeenCalledTimes(1000);
    // 1001st distinct row hits size === 1000, clearing the set before adding j-1000
    await capRefuser.failed(keyRow(1000), WakeRefusalReason.Failed);
    expect(warn).toHaveBeenCalledTimes(1001);
    // j-0 was cleared so it warns again; j-1000 is kept so it does not
    await capRefuser.failed(keyRow(0), WakeRefusalReason.Failed);
    await capRefuser.failed(keyRow(1000), WakeRefusalReason.Failed);
    expect(warn).toHaveBeenCalledTimes(1002);

    // refuseWake: undefined resolves cleanly
    const noWrite = wakeRefuserOf(
      { ...customStore, refuseWake: undefined },
      asFixture<OwnBuild>({ application: "shop", ref: BUILD }),
      asFixture<FrameworkLog>({ warn }),
    );
    await expect(noWrite.failed(ROOT, WakeRefusalReason.Failed)).resolves.toBeUndefined();
  });
});
