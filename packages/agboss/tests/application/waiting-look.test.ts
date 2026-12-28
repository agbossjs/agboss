/**
 * #786: the look at the rows no claim of this worker takes, on a store that another application shares: it refuses nothing for
 * another pool than its own, and leaves another application's notices alone.
 */
import { describe, expect, it, vi } from "vitest";
import type { OwnBuild } from "../../src/app/own-build.js";
import { wakeRefuserOf } from "../../src/application/wake-refuser.js";
import { waitingLookOf, type WaitingSources } from "../../src/application/waiting-look.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";
import type { FrameworkLog } from "../../src/infrastructure/logger.js";
import type { QueuedRootExecution } from "../../src/infrastructure/root-execution-queue.repository.js";
import type { DemandQuery } from "../../src/infrastructure/wake-demand.js";
import {
  WakeRefusalKind,
  WakeRefusalReason,
  type WaitingKind,
  type WaitingRow,
} from "../../src/infrastructure/wake-refusals.js";
import { asFixture } from "../helpers/as-fixture.js";

const NOW = new Date("2026-01-01T12:00:00.000Z");
const TENANT = "acme";
const BUILD = { buildId: "build-own", buildSequence: 3 };

const rootOf = (executionId: string, fields: Partial<QueuedRootExecution> = {}) =>
  asFixture<QueuedRootExecution>({
    ...{ tenantId: TENANT, executionId, threadId: executionId, workflow: "desk", start: "start" },
    ...{ status: ExecutionRecordStatus.Queued, queuedAt: NOW, ...fields },
  });

/** One look over `roots` and `notices`; what was refused, by row: its reason and the build it is for. */
async function looked(roots: readonly QueuedRootExecution[], notices: readonly string[] = []) {
  const refused: Record<string, readonly unknown[]> = {};
  const queries: DemandQuery[] = [];
  const idsOf = (kind: WaitingKind): readonly string[] => {
    if (kind === WakeRefusalKind.Notice) return notices;
    return kind === WakeRefusalKind.QueuedRoot ? roots.map((one) => one.executionId) : [];
  };
  const leases = {
    findWaitingRows: (kind: WaitingKind, { query }: { readonly query: DemandQuery }) => {
      queries.push(query);
      const items = idsOf(kind).map((rowId): WaitingRow => ({
        ...{ kind, tenantId: TENANT, rowId, rootExecutionId: rowId, version: "1" },
      }));
      return Promise.resolve({ items });
    },
    sweepWakeRefusals: () => Promise.resolve(0),
    wakeVersionOf: () => Promise.resolve("1"),
    refuseWake: ({ rowId, reason, build }: { rowId: string; reason: string; build?: unknown }) => {
      refused[rowId] = [reason, build];
      return Promise.resolve(true);
    },
    isCancelRequested: () => Promise.resolve(false),
    stopOf: () => Promise.resolve(undefined),
  };
  // no root or child here names a build, so what this build may claim of others' decides nothing
  const own = asFixture<OwnBuild>({
    ...{ application: "shop", ref: BUILD, snapshot: { workflows: {} }, clock: { now: () => NOW } },
    refreshedRank: () => Promise.resolve(BUILD.buildSequence),
    records: { listBuilds: () => Promise.resolve([]) },
  });
  const unread = roots.filter((one) => one.payloadCodec === "zstd");
  const look = waitingLookOf(
    asFixture<WaitingSources>({
      infrastructure: {
        rootQueue: {
          findByTenantIdAndExecutionId: (_tenant: string, id: string) =>
            Promise.resolve(roots.find((one) => one.executionId === id)),
          codecBlocked: () => Promise.resolve({ count: unread.length, rows: unread }),
        },
        childQueue: {},
        clock: { now: () => NOW },
        payloadCodec: { knownIds: ["gzip"], unknownWait: 600_000 },
      },
      leases,
      own,
      refuser: wakeRefuserOf(leases, own, asFixture<FrameworkLog>({ warn: vi.fn() })),
      workflows: new Set(["desk"]),
      recipients: () => ["listener:mine"],
      signal: new AbortController().signal,
    }),
  );
  await look.run();
  return { refused, queries };
}

describe("#786: the look at the rows no claim of this worker takes", () => {
  it("a notice to a listener it does not know is refused for its own pool, never for another application's", async () => {
    const { refused, queries } = await looked([], ["p-1:listener:mine", "p-2:listener:theirs"]);
    expect(refused).toEqual({ "p-2:listener:theirs": [WakeRefusalReason.Unknown, BUILD] });
    for (const query of queries)
      expect(query).toEqual({ primaryBuildId: BUILD.buildId, workflows: ["desk"] });
    expect(queries).toHaveLength(3);
  });

  it("a queued root of another application's workflow, and one whose codec it lacks, are refused for its own pool", async () => {
    const { refused } = await looked([
      rootOf("theirs", { workflow: "till" }),
      rootOf("unread", { payloadCodec: "zstd" }),
      rootOf("mine", { payloadCodec: "gzip" }),
    ]);
    expect(refused).toEqual({
      theirs: [WakeRefusalReason.Unknown, BUILD],
      unread: [WakeRefusalReason.Blocked, BUILD],
    });
  });

  it("what waits on its thread behind a root it cannot read is refused with it; the one before, or on another thread, is not", async () => {
    const at = (ms: number) => new Date(NOW.getTime() + ms);
    const { refused } = await looked([
      rootOf("before", { threadId: "t", queuedAt: at(0) }),
      rootOf("unread", { threadId: "t", queuedAt: at(1), payloadCodec: "zstd" }),
      rootOf("behind", { threadId: "t", queuedAt: at(2) }),
      rootOf("beside", { threadId: "u", queuedAt: at(2) }),
      rootOf("elsewhere", { threadId: "t", tenantId: "other", queuedAt: at(2) }),
    ]);
    expect(refused).toEqual({
      unread: [WakeRefusalReason.Blocked, BUILD],
      behind: [WakeRefusalReason.Blocked, BUILD],
    });
  });

  it("handles schedule intervals, missing own.ref, optional methods, cached eligibility, abort, paging, blockedHere, missing root, multiple unread heads, and child status", async () => {
    let now = 2_000_000;
    const sweepWakeRefusals = vi.fn(() => Promise.resolve(0));
    const findWaitingRows = vi.fn(() => Promise.resolve({ items: [] as WaitingRow[] }));
    const listBuilds = vi.fn(() => Promise.resolve([]));
    const blockedHere = vi.fn(() => Promise.resolve());
    const leftByBuild = vi.fn(() => Promise.resolve());
    const makeSources = (over: Record<string, unknown> = {}) =>
      asFixture<WaitingSources>({
        infrastructure: {
          rootQueue: {
            findByTenantIdAndExecutionId: () => Promise.resolve(undefined),
            codecBlocked: () => Promise.resolve(undefined),
          },
          childQueue: { findByTenantIdAndExecutionId: () => Promise.resolve(undefined) },
          clock: { now: () => new Date(now) },
          payloadCodec: { knownIds: ["gzip"], unknownWait: 600_000 },
        },
        leases: { findWaitingRows, sweepWakeRefusals },
        own: {
          application: "shop",
          ref: BUILD,
          snapshot: { workflows: {} },
          clock: { now: () => new Date(now) },
          refreshedRank: () => Promise.resolve(BUILD.buildSequence),
          records: { listBuilds },
        },
        claims: {},
        refuser: { blockedHere, leftByBuild },
        workflows: new Set(["desk"]),
        recipients: () => ["listener:mine"],
        signal: new AbortController().signal,
        ...over,
      });

    // No own.ref returns early without sweeping or listing
    const noRef = waitingLookOf(makeSources({ own: { application: "shop", ref: undefined } }));
    await noRef.run();
    expect(sweepWakeRefusals).not.toHaveBeenCalled();
    expect(findWaitingRows).not.toHaveBeenCalled();

    // Interval gating: runs at 0, skips at +29_999, runs at +30_000 (no sweep), sweeps at +600_000
    const look = waitingLookOf(makeSources());
    await look.run();
    expect(sweepWakeRefusals).toHaveBeenCalledTimes(1);
    expect(findWaitingRows).toHaveBeenCalledTimes(3);

    now += 29_999;
    await look.run();
    expect(findWaitingRows).toHaveBeenCalledTimes(3);

    now += 1;
    await look.run();
    expect(findWaitingRows).toHaveBeenCalledTimes(6);
    expect(sweepWakeRefusals).toHaveBeenCalledTimes(1);

    now += 600_000;
    await look.run();
    expect(sweepWakeRefusals).toHaveBeenCalledTimes(2);

    // Optional store methods undefined (sweepWakeRefusals, findWaitingRows, codecBlocked)
    const sparse = waitingLookOf(
      makeSources({
        leases: { findWaitingRows: undefined, sweepWakeRefusals: undefined },
        infrastructure: {
          rootQueue: {
            findByTenantIdAndExecutionId: () => Promise.resolve(undefined),
            codecBlocked: undefined,
          },
          childQueue: { findByTenantIdAndExecutionId: () => Promise.resolve(undefined) },
          clock: { now: () => new Date(now) },
          payloadCodec: undefined,
        },
      }),
    );
    await expect(sparse.run()).resolves.toBeUndefined();

    // Abort mid-page stops before checking remaining rows; blocked calls blockedHere (not leftByBuild)
    const ac = new AbortController();
    const at = (ms: number) => new Date(NOW.getTime() + ms);
    const head1 = rootOf("head-1", { threadId: "t1", queuedAt: at(1), payloadCodec: "zstd" });
    const head2 = rootOf("head-2", { threadId: "t2", queuedAt: at(1), payloadCodec: "zstd" });
    const behindT1 = rootOf("behind-t1", { threadId: "t1", queuedAt: at(2) });
    const findRoot = vi.fn((_t: string, id: string) => {
      if (id === "missing") return Promise.resolve(undefined);
      if (id === "behind-t1") return Promise.resolve(behindT1);
      if (id === "abort-1") {
        ac.abort();
        return Promise.resolve(undefined);
      }
      return Promise.resolve(undefined);
    });
    const pagedRows = vi
      .fn()
      .mockResolvedValueOnce({
        items: [
          {
            kind: WakeRefusalKind.QueuedRoot,
            tenantId: TENANT,
            rowId: "behind-t1",
            rootExecutionId: "behind-t1",
            version: "1",
          },
        ],
        next: "p2",
      })
      .mockResolvedValueOnce({
        items: [
          {
            kind: WakeRefusalKind.QueuedRoot,
            tenantId: TENANT,
            rowId: "missing",
            rootExecutionId: "missing",
            version: "1",
          },
          {
            kind: WakeRefusalKind.QueuedRoot,
            tenantId: TENANT,
            rowId: "abort-1",
            rootExecutionId: "abort-1",
            version: "1",
          },
          {
            kind: WakeRefusalKind.QueuedRoot,
            tenantId: TENANT,
            rowId: "after-abort",
            rootExecutionId: "after-abort",
            version: "1",
          },
        ],
      })
      .mockResolvedValueOnce({
        items: [
          {
            kind: WakeRefusalKind.QueuedChild,
            tenantId: TENANT,
            rowId: "c-missing",
            rootExecutionId: "r",
            version: "1",
          },
          {
            kind: WakeRefusalKind.QueuedChild,
            tenantId: TENANT,
            rowId: "c-running",
            rootExecutionId: "r",
            version: "1",
          },
          {
            kind: WakeRefusalKind.QueuedChild,
            tenantId: TENANT,
            rowId: "c-queued",
            rootExecutionId: "r",
            version: "1",
          },
        ],
      })
      .mockResolvedValueOnce({ items: [] });
    const findChild = vi.fn((_t: string, id: string) => {
      if (id === "c-missing") return Promise.resolve(undefined);
      if (id === "c-running") return Promise.resolve({ status: ExecutionRecordStatus.Running });
      return Promise.resolve({
        status: ExecutionRecordStatus.Queued,
        snapshotHash: "other-snap",
        buildSequence: 99,
      });
    });
    const pagedLook = waitingLookOf(
      makeSources({
        infrastructure: {
          rootQueue: {
            findByTenantIdAndExecutionId: findRoot,
            codecBlocked: () => Promise.resolve({ count: 2, rows: [head1, head2] }),
          },
          childQueue: { findByTenantIdAndExecutionId: findChild },
          clock: { now: () => new Date(now) },
          payloadCodec: { knownIds: ["gzip"], unknownWait: 600_000 },
        },
        leases: { findWaitingRows: pagedRows, sweepWakeRefusals },
        signal: ac.signal,
      }),
    );
    blockedHere.mockClear();
    leftByBuild.mockClear();
    await pagedLook.run();
    expect(blockedHere).toHaveBeenCalledTimes(1);
    expect(leftByBuild).not.toHaveBeenCalled();
    expect(findRoot.mock.calls.map(([, id]) => id)).toEqual(["behind-t1", "missing", "abort-1"]);
    // Once aborted on root page, child and notice pages stop at the first row
    expect(findChild).not.toHaveBeenCalled();

    // Child verdicts when signal is NOT aborted
    const childLook = waitingLookOf(
      makeSources({
        leases: {
          findWaitingRows: vi
            .fn()
            .mockResolvedValueOnce({ items: [] })
            .mockResolvedValueOnce({
              items: [
                {
                  kind: WakeRefusalKind.QueuedChild,
                  tenantId: TENANT,
                  rowId: "c-missing",
                  rootExecutionId: "r",
                  version: "1",
                },
                {
                  kind: WakeRefusalKind.QueuedChild,
                  tenantId: TENANT,
                  rowId: "c-running",
                  rootExecutionId: "r",
                  version: "1",
                },
                {
                  kind: WakeRefusalKind.QueuedChild,
                  tenantId: TENANT,
                  rowId: "c-queued",
                  rootExecutionId: "r",
                  version: "1",
                },
              ],
            })
            .mockResolvedValueOnce({ items: [] }),
          sweepWakeRefusals,
        },
        infrastructure: {
          rootQueue: {
            findByTenantIdAndExecutionId: () => Promise.resolve(undefined),
            codecBlocked: () => Promise.resolve(undefined),
          },
          childQueue: { findByTenantIdAndExecutionId: findChild },
          clock: { now: () => new Date(now) },
          payloadCodec: undefined,
        },
      }),
    );
    leftByBuild.mockClear();
    await childLook.run();
    expect(findChild.mock.calls.map(([, id]) => id)).toEqual([
      "c-missing",
      "c-running",
      "c-queued",
    ]);
    expect(leftByBuild).toHaveBeenCalledTimes(1);
    expect(leftByBuild).toHaveBeenCalledWith(
      expect.objectContaining({ rowId: "c-queued" }),
      "1",
      WakeRefusalReason.Incompatible,
    );

    // codecs undefined never invokes codecBlocked
    const codecBlockedSpy = vi.fn(() => Promise.resolve({ count: 0, rows: [] }));
    const noCodecLook = waitingLookOf(
      makeSources({
        infrastructure: {
          rootQueue: {
            findByTenantIdAndExecutionId: () => Promise.resolve(rootOf("ok", { workflow: "desk" })),
            codecBlocked: codecBlockedSpy,
          },
          childQueue: { findByTenantIdAndExecutionId: () => Promise.resolve(undefined) },
          clock: { now: () => new Date(now) },
          payloadCodec: undefined,
        },
        leases: {
          findWaitingRows: vi
            .fn()
            .mockResolvedValueOnce({
              items: [
                {
                  kind: WakeRefusalKind.QueuedRoot,
                  tenantId: TENANT,
                  rowId: "ok",
                  rootExecutionId: "ok",
                  version: "1",
                },
              ],
            })
            .mockResolvedValue({ items: [] }),
          sweepWakeRefusals,
        },
      }),
    );
    await noCodecLook.run();
    expect(codecBlockedSpy).not.toHaveBeenCalled();
  });

  it("reuses cached eligibility instances across runs so newer-format warnings fire once", async () => {
    let now = 3_000_000;
    const warn = vi.fn();
    const look = waitingLookOf(
      asFixture<WaitingSources>({
        infrastructure: {
          rootQueue: {
            findByTenantIdAndExecutionId: () => Promise.resolve(undefined),
            codecBlocked: undefined,
          },
          childQueue: { findByTenantIdAndExecutionId: () => Promise.resolve(undefined) },
          clock: { now: () => new Date(now) },
          payloadCodec: undefined,
        },
        leases: {
          findWaitingRows: () => Promise.resolve({ items: [] }),
          sweepWakeRefusals: () => Promise.resolve(0),
        },
        own: {
          application: "shop",
          ref: { ...BUILD, snapshotHash: "mine" },
          snapshot: { workflows: {} },
          clock: { now: () => new Date(now) },
          refreshedRank: () => Promise.resolve(BUILD.buildSequence),
          records: { listBuilds: () => Promise.resolve([{ snapshotHash: "newer-hash" }]) },
          oldSnapshot: () => Promise.resolve({ kind: "newer-format", format: 99 }),
          sources: {},
          log: { warn },
        },
        claims: {},
        refuser: { blockedHere: vi.fn(), leftByBuild: vi.fn() },
        workflows: new Set(["desk"]),
        recipients: () => [],
        signal: new AbortController().signal,
      }),
    );
    await look.run();
    expect(warn).toHaveBeenCalledTimes(2);
    now += 30_000;
    await look.run();
    expect(warn).toHaveBeenCalledTimes(2);
  });
});
