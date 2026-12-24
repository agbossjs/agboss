/**
 * #786: what each timer's look keeps of a due pause it did not move — another build's to do, failed, or unknown here —, so that
 * it is not demand at once again; one that was cut by the instance's stop, done, or is another application's, is not refused.
 */
import { describe, expect, it, vi } from "vitest";
import { ExpiryLook, type ExpirySources } from "../../src/application/pause-expiry-look.js";
import { PollLook, type PollSources } from "../../src/application/pause-poll-look.js";
import { ReminderLook, type ReminderSources } from "../../src/application/pause-reminder-look.js";
import { ResendLook, type ResendSources } from "../../src/application/pause-resend-look.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { PauseStatus, type PauseRecord } from "../../src/infrastructure/pause-record.js";
import { WakeRefusalKind, WakeRefusalReason } from "../../src/infrastructure/wake-refusals.js";
import { asFixture } from "../helpers/as-fixture.js";

const NOW = new Date("2026-01-01T12:00:00.000Z");
const EARLIER = new Date(NOW.getTime() - 60_000);
const LATER = new Date(NOW.getTime() + 60_000);

const pauseOf = (pauseId: string, fields: Partial<PauseRecord> = {}): PauseRecord =>
  asFixture<PauseRecord>({
    ...{ tenantId: "acme", rootExecutionId: "root-1", pauseId, status: PauseStatus.Pending },
    ...{ expiresAt: EARLIER, remindAt: EARLIER, nextPollAt: EARLIER, askedAt: EARLIER },
    ...{ isSent: false, ...fields },
  });
const DUE = pauseOf("p-1");

const incompatible = () =>
  new ExecutionError.IncompatibleResume(
    asFixture<ConstructorParameters<typeof ExecutionError.IncompatibleResume>[0]>({
      ...{ threadId: "t", executionId: "root-1", problems: ["changed"] },
      ...{ paused: { workflowVersion: "1" }, current: { workflowVersion: "2" } },
    }),
  );

/** One look at `DUE`, whose workflow does `work`; what was left, as `[pause, kind, reason]`. */
type Work = () => Promise<unknown>;
function lookOf(
  kind: WakeRefusalKind,
  work: Work,
  { stop = new AbortController(), workflow = "desk", siblings = [DUE] as PauseRecord[] } = {},
) {
  const left: unknown[][] = [];
  const leave = vi.fn((pause: PauseRecord, ...rest: unknown[]) => {
    left.push([pause.pauseId, ...rest]);
    return Promise.resolve();
  });
  const page = () => Promise.resolve([DUE]);
  const shared = {
    records: { findByTenantIdAndRunId: () => Promise.resolve({ workflow }) },
    clock: { now: () => NOW },
    log: { warn: vi.fn() },
    signal: stop.signal,
    leave,
  };
  const mine = new Map([["desk", work]]);
  const looks = {
    [WakeRefusalKind.Expiry]: () =>
      new ExpiryLook(
        asFixture<ExpirySources>({
          ...shared,
          pauses: {
            findPendingByExpiresAtBefore: page,
            findAllByTenantIdAndRootExecutionId: () => Promise.resolve(siblings),
          },
          expiries: mine,
        }),
      ),
    [WakeRefusalKind.Poll]: () =>
      new PollLook(
        asFixture<PollSources>({ ...shared, pauses: { findDuePolls: page }, polls: mine }),
      ),
    [WakeRefusalKind.Resend]: () =>
      new ResendLook(
        asFixture<ResendSources>({
          ...shared,
          pauses: {
            findPendingUnsentReassignedBefore: page,
            findByTenantIdAndPauseId: () => Promise.resolve(DUE),
          },
          resends: mine,
        }),
      ),
    [WakeRefusalKind.Reminder]: () =>
      new ReminderLook(
        asFixture<ReminderSources>({
          ...shared,
          pauses: { findPendingByRemindAtBefore: page, remindByTenantIdAndPauseId: work },
          ...{ bundles: new Set(["desk"]), recipientsOf: () => ({}), delivered: vi.fn() },
        }),
      ),
  };
  const run = async () => {
    const look = looks[kind as keyof typeof looks]();
    await look.run();
    await look.settled();
    return left;
  };
  return { run, stop, shared };
}

const KINDS = [
  WakeRefusalKind.Expiry,
  WakeRefusalKind.Poll,
  WakeRefusalKind.Resend,
  WakeRefusalKind.Reminder,
];

describe("#786: a due pause a timer's look did not move", () => {
  it.each(KINDS)("%s: one that failed is left as failed", async (kind) => {
    const { run } = lookOf(kind, () => Promise.reject(new Error("down")));
    expect(await run()).toEqual([["p-1", kind, WakeRefusalReason.Failed]]);
  });

  it.each(KINDS)("%s: one that was done is not left", async (kind) => {
    const { run } = lookOf(kind, () => Promise.resolve(undefined));
    expect(await run()).toEqual([]);
  });

  it.each(KINDS)("%s: one the instance's stop cut is not left", async (kind) => {
    const stop = new AbortController();
    const { run } = lookOf(
      kind,
      () => {
        stop.abort();
        return Promise.reject(new Error("cut"));
      },
      { stop },
    );
    expect(await run()).toEqual([]);
  });

  it.each(KINDS)("%s: one of another application's workflow is not left", async (kind) => {
    const { run } = lookOf(kind, () => Promise.reject(new Error("never")), { workflow: "other" });
    expect(await run()).toEqual([]);
  });
});

describe("#786: a due pause of another build", () => {
  it("expiry: every due pause of the tree is left as incompatible, one that is not due or not open is not", async () => {
    const siblings = [
      DUE,
      pauseOf("p-2"),
      pauseOf("p-later", { expiresAt: LATER }),
      pauseOf("p-none", { expiresAt: undefined }),
      pauseOf("p-over", { status: PauseStatus.Resolved }),
    ];
    const { run, shared } = lookOf(WakeRefusalKind.Expiry, () => Promise.reject(incompatible()), {
      siblings,
    });

    expect(await run()).toEqual([
      ["p-1", WakeRefusalKind.Expiry, WakeRefusalReason.Incompatible],
      ["p-2", WakeRefusalKind.Expiry, WakeRefusalReason.Incompatible],
    ]);
    // the sweep's log names such a root
    expect(shared.log.warn).not.toHaveBeenCalled();
  });

  it.each([WakeRefusalReason.Incompatible, WakeRefusalReason.Unknown])(
    "poll: the reason the workflow gave is kept: %s",
    async (reason) => {
      const { run } = lookOf(WakeRefusalKind.Poll, () => Promise.resolve(reason));
      expect(await run()).toEqual([["p-1", WakeRefusalKind.Poll, reason]]);
    },
  );
});
