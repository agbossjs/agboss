/**
 * #1400, #1689: the removal of old rows beside the recovery of crashed runs. One that hangs, whichever rows it is at,
 * keeps no crashed run waiting; no second removal starts beside it, and a stop waits for it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  startRecoverySweep,
  SWEEP_EVERY,
  type RecoverySweep,
} from "../../src/infrastructure/recovery.js";
import type { RetentionSources } from "../../src/infrastructure/retention-sweep.js";
import { untriedFailure } from "../../src/infrastructure/unreadable-records.js";
import { VirtualClock } from "../../src/testing/clock.js";
import type { Turn } from "../../src/turns/index.js";
import { hours, seconds } from "../../src/units/index.js";

const CRASHED = {
  id: "turn-1",
  runId: "run-1",
  threadId: "thread-1",
  tenantId: "default",
  workflow: "orders-workflow",
  status: "running",
} as Turn;

let sweep: RecoverySweep | undefined;
let release: () => void = () => undefined;

afterEach(async () => {
  release();
  await sweep?.stop();
  sweep = undefined;
  release = () => undefined;
});

/** A removal that ends only when the test lets it. */
const held = () =>
  vi.fn(
    () =>
      new Promise<never>((_resolve, reject) => {
        release = () => {
          reject(new Error("released"));
        };
      }),
  );

const records = { findByTenantIdAndRunId: () => Promise.resolve(undefined) };

/** Each kind of rows with a store of its own, whose removal is `remove`. */
const KINDS: readonly (readonly [string, (remove: () => Promise<never>) => object])[] = [
  ["the pause records", (remove) => ({ pauses: { deleteByResolvedAtBefore: remove } })],
  [
    "the notices of unknown receivers",
    (remove) => ({ pauses: { setAsideStaleNoticesBefore: remove } }),
  ],
  ["the mesh requests", (remove) => ({ meshRequests: { deleteExpired: remove } })],
  [
    "the kept executions",
    (remove) => ({
      executionHistory: { deleteExpired: remove },
      executionRecordRetention: hours(1),
    }),
  ],
  [
    "the payloads of kept executions",
    (remove) => ({
      executionHistory: { compactPayloadsBefore: remove },
      fullPayloadGraceWindow: hours(1),
    }),
  ],
  [
    "the headers of executions that no longer run",
    (remove) => ({ executionHistory: { query: remove }, treeRecords: records }),
  ],
  ["the fenced effects", (remove) => ({ fencedEffects: { deleteExpired: remove } })],
  [
    "the audit log",
    (remove) => ({
      auditLog: { deleteExpired: remove },
      treeRecords: records,
      auditLogRetention: hours(1),
    }),
  ],
  [
    "the streams",
    (remove) => ({ executionStreams: { deleteExpired: remove }, treeRecords: records }),
  ],
  [
    "the idle threads",
    (remove) => ({
      threadRecords: { ...records, deleteIdleThreads: remove },
      threadTtls: new Map([["orders-workflow", hours(1)]]),
    }),
  ],
  [
    "the leases of ended trees",
    (remove) => ({
      endedTrees: {
        leases: { deleteEndedTreeMetadataBefore: remove },
        isEnded: () => Promise.resolve(true),
        horizon: hours(1),
      },
    }),
  ],
  [
    "the fence rows of ended trees",
    (remove) => ({
      endedTrees: {
        leases: {
          deleteEndedTreeMetadataBefore: () => Promise.resolve([]),
          deleteCollectableFencesBefore: remove,
        },
        isEnded: () => Promise.resolve(true),
        horizon: hours(1),
        stores: {},
      },
    }),
  ],
  ["the outbound calls", (remove) => ({ outboundCalls: { deleteExpired: remove } })],
  [
    "the cost ledger",
    (remove) => ({ ledger: { deleteByMadeAtBefore: remove }, ledgerEntryRetention: hours(1) }),
  ],
  [
    "the files and the queued roots",
    (remove) => ({ expiries: [{ what: "the files", remove, retention: 0 }] }),
  ],
];

/** A sweep over `sources`, on a store whose crashed root appears when `crash` is called. */
function sweeping(sources: Partial<RetentionSources>) {
  const clock = new VirtualClock();
  const running: Turn[] = [];
  const recover = vi.fn(() => Promise.resolve());
  const log = { debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const onTtlSweep = vi.fn(() => Promise.resolve());
  sweep = startRecoverySweep({
    records: { findByStatus: () => Promise.resolve({ items: running }) } as never,
    workflows: new Map([["orders-workflow", recover]]),
    log: log as never,
    signal: new AbortController().signal,
    clock,
    pauseRecordRetention: hours(24),
    observer: { onTtlSweep },
    ...sources,
    pauses: {
      setAsideStaleNoticesBefore: () => Promise.resolve([]),
      deleteByResolvedAtBefore: () => Promise.resolve(),
      ...(sources.pauses as object | undefined),
    } as never,
  });
  return { clock, recover, log, onTtlSweep, crash: () => running.push(CRASHED), sweep };
}

describe("#1400: a removal of old rows that hangs beside the recovery of crashed runs", () => {
  it.each(KINDS)(
    "%s: the next look recovers the run, and starts no second removal",
    async (_what, sourcesOf) => {
      const remove = held();
      const { clock, recover, crash } = sweeping(sourcesOf(remove));
      await vi.waitFor(() => {
        expect(remove).toHaveBeenCalledOnce();
      });
      crash();

      await clock.advance(SWEEP_EVERY);
      expect(recover).toHaveBeenCalledOnce();

      await clock.advance(SWEEP_EVERY);
      await clock.advance(SWEEP_EVERY);
      expect(recover.mock.calls.length).toBeGreaterThan(1);
      expect(remove).toHaveBeenCalledOnce();
    },
  );

  it("a stop waits for it", async () => {
    const remove = held();
    const { clock, sweep: one } = sweeping({
      expiries: [{ what: "the files", remove, retention: 0 }],
    });
    await clock.advance(seconds(1));
    let hasStopped = false;

    const stopped = one.stop().then(() => {
      hasStopped = true;
    });
    await clock.advance(seconds(1));
    expect(hasStopped).toBe(false);

    release();
    await stopped;
    expect(hasStopped).toBe(true);
  });
});

describe("#1400: a sweep whose files all wait for their next try", () => {
  it("is told to the observers at every look, and once in the log, as detail", async () => {
    const failure = untriedFailure({ record: "a2a file", ids: "1 met before and left alone" });
    const { clock, log, onTtlSweep } = sweeping({
      expiries: [
        { what: "the files", remove: (): Promise<number> => Promise.reject(failure), retention: 0 },
      ],
    });
    await clock.advance(SWEEP_EVERY);
    await clock.advance(SWEEP_EVERY);

    expect(onTtlSweep.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(onTtlSweep).toHaveBeenLastCalledWith(
      expect.objectContaining({
        categories: expect.arrayContaining([
          expect.objectContaining({
            category: "the files",
            error: expect.objectContaining({ code: failure.code }) as unknown,
          }),
        ]) as unknown,
      }),
    );
    expect(log.debug).toHaveBeenCalledOnce();
    expect(log.error).not.toHaveBeenCalled();
  });
});
