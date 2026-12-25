/**
 * #508 — the re-review of the outbound-call protocol, one scenario per finding: a send that never
 * returns bounds close, cancel and the other instance's wait; a result not stored is never replayed
 * as one; a live attempt blocks a yield; nothing read or exported carries a fingerprint; a
 * AttemptSuperseded attempt is logged on the instance's log; a joined call is told apart by `instanceof`
 * alone.
 */
import { OutboundCallError } from "../../src/core/error-families/effect-errors.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LeaseAttempts } from "../../src/app/lease-yields.js";
import {
  ExecutionAuditEventKind,
  LeaseTakeoverReason,
  OutboundCallEventOutcome,
  ExecutionHistoryRepository,
  ExecutionLeaseRepository,
  Injectable,
  InMemoryFencedEffectRepository,
  InMemoryOutboundCallRepository,
  Logger,
  OutboundCallRepository,
  OutboundCallSendStatus,
  OutboundCallStatus,
} from "../../src/index.js";
import { ExecutionCancelledError } from "../../src/core/errors.js";
import { type EffectKey } from "../../src/stores/index.js";
import { maskedTextOf } from "../../src/app/outbound-call-parts.js";
import { superseded } from "../../src/app/outbound-call-endings.js";
import { joinedOrMade } from "../../src/app/outbound-call-join.js";
import { getEventListeners } from "node:events";
import { stateOf } from "../../src/app/outbound-call-business.js";
import { Clock, StoreClock } from "../../src/infrastructure/clock.js";
import { IN_MEMORY_DATABASE } from "../../src/infrastructure/in-memory-database.js";
import { ChargeOrderAction } from "./fixtures/outbound-call.workflow.js";
import { REDACTED } from "../../src/app/outbound-call-errors.js";
import { testUnit, testWith, type TestApp, type VirtualClock } from "../../src/testing/index.js";
import { hours, kilobytes, minutes, seconds, type Milliseconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { logged, RecordingLogger, recordingLog, resetLogged } from "../helpers/log.js";
import { instance, settle } from "./fixtures/fence-takeover.js";
import {
  BusinessKeyApplication,
  CashierWorkflow,
  ChargeOrderWorkflow,
  ledger,
  letLedgerGo,
  resetLedger,
  SendChargeStart,
  SendChargesWorkflow,
  SendChargeWorkflow,
} from "./fixtures/business-key.workflow.js";
import { heard, OutboundCallLog, resetRuns } from "./fixtures/outbound-call.workflow.js";
import { ends, resetRecovery } from "../infrastructure/fixtures/recovery.workflow.js";
import { Application } from "../../src/application/application.js";
import {
  exportedRecordLine,
  historyRecordsOf,
} from "../../src/infrastructure/execution-history-export.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { MODEL_PROVIDERS } from "../judges/fixtures/judged.workflow.js";
import { gateway, letChargesGo, resetGateway } from "./fixtures/payment-gateway.js";
import { untilReached } from "../helpers/reached.js";
import { passLive } from "../helpers/live-time.js";
import { ExecutionStatus } from "../../src/app/types.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";

const services = [RecordingLogger];
const test = testWith(BusinessKeyApplication, { services });
const two = testWith(BusinessKeyApplication, { instances: 2, services });
const charge = { orderId: "42", amountUsd: 10 };

/** Until `count` outbound charges of the business-key fixture are frozen. */
async function frozenLedger(count: number): Promise<void> {
  await untilReached(() => ledger.frozen.length >= count, `${String(count)} charges never froze`);
}

/** A charge that never returns, whatever its step's signal says. */
function hungCharge(): void {
  Object.assign(ledger, { freeze: 1, ignoresAbort: true });
}

/** Whether `promise` settled — either way — once the steps of `advance` ran. */
function settledFlag(promise: Promise<unknown>): () => boolean {
  let isSettled = false;
  promise.then(
    () => (isSettled = true),
    () => (isSettled = true),
  );
  return () => isSettled;
}

/** The business-key application, its root executions kept (#401) and its calls heard. */
@Application({
  name: "kept-business-key-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [CashierWorkflow, ChargeOrderWorkflow, SendChargeWorkflow, SendChargesWorkflow],
  providers: [...MODEL_PROVIDERS, InMemoryFencedEffectRepository],
  budgets: TEST_BUDGETS,
  observers: [OutboundCallLog],
  retention: { executionRecords: hours(24) },
})
class KeptBusinessKeyApplication {}

const kept = testWith(KeptBusinessKeyApplication);

/**
 * `app` sends a charge that never returns, then cancels its thread: under #1852 the cancel waits
 * for the step (`sendOnce` does not return until its attempt `timeout`, `minutes(2)`), so neither
 * `cancelled` nor the pass finishes before `deadline`.
 */
async function hungAndCancelled(
  app: TestApp,
  threadId: string,
): Promise<{
  readonly execution: Promise<unknown>;
  readonly isCancelled: () => boolean;
  readonly isReleasing: () => boolean;
}> {
  const released = vi.spyOn(LeaseAttempts.prototype, "settled");
  hungCharge();
  const execution = execute(app, SendChargeStart, charge, { threadId });
  execution.catch(() => undefined);
  await frozenLedger(1);
  const isCancelled = settledFlag(app.cancel(threadId, { tenantId: "default" }));
  await settle();
  const isReleasing = () => isCancelled() && released.mock.calls.length > 0;
  return { execution, isCancelled, isReleasing };
}

/** The `timeout` the fixtures' calls are sent with. */
const ATTEMPT_TIMEOUT = minutes(2);

/** When the attempt sent at `sentAt` stops being waited for: its start + the call's `timeout`. */
const deadlineOf = (sentAt: number): number => sentAt + ATTEMPT_TIMEOUT;

/**
 * Moves `clock` to the hung attempt's `deadline`, then runs the turns until `execution` settled —
 * its lease's release given up, its renewals stopped — so the lease's 30 s run from there.
 */
async function givenUpAt(
  clock: VirtualClock,
  deadline: number,
  execution: Promise<unknown>,
): Promise<void> {
  const isDone = settledFlag(execution);
  await advancedTo(clock, deadline);
  await untilReached(isDone, "the execution never settled at its attempt's deadline");
}

/** Moves `clock` to `at`, exactly — for live instances: their renewals reach the store in time (#534). */
const advancedTo = async (clock: VirtualClock, at: number): Promise<void> => {
  await passLive(clock, (at - clock.now().getTime()) as Milliseconds);
  await settle();
};

beforeEach(() => {
  resetRecovery();
  resetRuns();
  resetLedger();
  resetGateway();
  resetLogged();
});

afterEach(() => {
  vi.restoreAllMocks();
  letLedgerGo();
  letChargesGo();
});

describe("#508 re-review HIGH1: a send that never returns bounds every wait on it", () => {
  test("close with a hung send: done at its timeout, the lease left to expire — never released under the attempt", async ({
    app,
    clock,
  }) => {
    await app.ready();
    hungCharge();
    execute(app, SendChargeStart, charge, { threadId: "thread-hung" }).catch(() => undefined);
    await frozenLedger(1);

    const isClosed = settledFlag(app.close({ timeout: seconds(10) }));
    for (let tick = 0; tick < 3 && !isClosed(); tick += 1) {
      await clock.advance(seconds(5));
      await settle();
    }

    expect(isClosed()).toBe(true);
  });

  test("cancel with a hung send: the cancel returns pending while the step waits, and the execution settles at the attempt's start + timeout — never hung", async ({
    app,
    clock,
  }) => {
    await app.ready();
    const deadline = deadlineOf(clock.now().getTime());
    const { execution, isCancelled, isReleasing } = await hungAndCancelled(app, "thread-c");
    const isDone = settledFlag(execution);

    await advancedTo(clock, deadline - 1);
    const isDoneBefore = isDone();
    await advancedTo(clock, deadline);
    await untilReached(isReleasing, "the cancelled pass never reached its lease's release");

    expect(isDoneBefore).toBe(false);
    expect(isCancelled()).toBe(true);
    expect(isDone()).toBe(true);
    await expect(execution).resolves.toMatchObject({ status: ExecutionStatus.Cancelled });
  });

  two(
    "after the attempt's timeout and the lease's expiry, the other instance takes the lease over and settles the call",
    async ({ apps, clock }) => {
      const [a, b] = [instance(apps, 0), instance(apps, 1)];
      await Promise.all([a.ready(), b.ready()]);
      const deadline = deadlineOf(clock.now().getTime());
      const { execution } = await hungAndCancelled(a, "thread-a");
      await givenUpAt(clock, deadline, execution);
      // the call's own timeout failed the step, but its send may still be out (#1317): the lease is
      // not released under it — the other instance finds the call in flight, never resends it
      const atDeadline = execute(b, SendChargeStart, charge);
      await expect(atDeadline).rejects.toFailWith(OutboundCallError.InFlight, { call: "charge" });

      // renewed until the deadline, the lease expires within its 30 s after it
      await advancedTo(clock, deadline + seconds(31));
      const settledByB = await execute(b, SendChargeStart, charge);

      expect(settledByB.output).toEqual({ chargeId: "ch-42-1" });
      expect(gateway.calls).toHaveLength(1);
      // the close of the lease is in the caller's audit log: the execution, the token it was held at
      const rows = await b.auditLogOf({
        tenantId: "default",
        rootExecutionId: settledByB.executionId,
      });
      expect(rows).toContainEqual(
        expect.objectContaining({
          outcome: OutboundCallEventOutcome.LeaseClosed,
          executionId: settledByB.executionId,
          closedLease: {
            rootExecutionId: "execution-1",
            leaseExecutionId: "execution-1",
            token: 1,
          },
        }),
      );
      expect(logged).toContainEqual(
        expect.objectContaining({ level: "warn", code: "outbound-call.lease-closed" }),
      );
    },
  );

  two(
    "the hung send returns after the takeover: its answer is fenced — not stored — and logged as an error",
    async ({ apps, clock }) => {
      const [a, b] = [instance(apps, 0), instance(apps, 1)];
      await Promise.all([a.ready(), b.ready()]);
      const deadline = deadlineOf(clock.now().getTime());
      const { execution: first } = await hungAndCancelled(a, "thread-late");
      await givenUpAt(clock, deadline, first);
      await advancedTo(clock, deadline + seconds(31));
      await execute(b, SendChargeStart, charge);

      letLedgerGo();
      await settle();
      const replayed = await execute(b, SendChargeStart, charge);

      expect(gateway.calls).toHaveLength(2);
      expect(ledger.outbound.at(-1)).toBe(OutboundCallSendStatus.Replayed);
      expect(replayed.output).toEqual({ chargeId: "ch-42-1" });
      expect(logged).toContainEqual(
        expect.objectContaining({
          level: "error",
          code: "outbound-call.answered-after-hand-over",
          message: expect.stringContaining('outbound call "charge" (charge on payments) attempt 1'),
        }),
      );
    },
  );
});

describe("#508 re-review HIGH2: a result not stored is never replayed as one", () => {
  test("a result above maxPayloadSize: the first call gets its answer and a warning is logged; the next under the key fails with OutboundCallError.ResultNotStored, nothing sent again", async ({
    app,
  }) => {
    gateway.padding = kilobytes(65);
    const first = await execute(app, SendChargeStart, charge);
    gateway.padding = 0;

    const again = execute(app, SendChargeStart, charge);

    await expect(again).rejects.toFailWith(OutboundCallError.ResultNotStored, {
      call: "charge",
      reason: "outbound-call.payload-too-large",
    });
    expect(first.output).toMatchObject({ chargeId: expect.stringMatching(/^ch-42-1x+$/u) });
    const [call] = await app.outboundCallsOf({
      tenantId: "default",
      rootExecutionId: first.executionId,
    });
    expect(call?.status).toBe(OutboundCallStatus.Completed);
    expect(gateway.calls).toHaveLength(1);
    expect(logged).toContainEqual(
      expect.objectContaining({ level: "warn", code: "outbound-call.result-not-stored" }),
    );
  });

  it("a text stored [redacted] — no mask could be applied — is logged as a warning, naming the call only", async () => {
    const { log, entries } = recordingLog();
    const run = {
      frame: { execution: { executionId: "execution-1", observability: undefined } },
      parts: { requiresMask: true, log },
      key: { name: "charge", tenantId: "default" },
      options: { target: "payments", operation: "charge" },
    } as never;

    expect(await maskedTextOf(run, "card of ann@example.com declined")).toBe(REDACTED);
    expect(entries).toEqual([
      expect.objectContaining({ level: "warn", code: "outbound-call.text-redacted" }),
    ]);
    expect(JSON.stringify(entries)).not.toContain("ann@example.com");
  });
});

describe("#508 re-review MEDIUM4: a fingerprint is kept in the store's row only", () => {
  kept(
    "no read, kept record, export, audit-log row or event carries the fingerprint — the store's row does",
    async ({ app }) => {
      Object.assign(ledger, { freeze: 1 });
      const pending = execute(app, SendChargeStart, charge, { threadId: "thread-pending" });
      pending.catch(() => undefined);
      await frozenLedger(1);
      const whilePending = (await app.pendingOutboundCallsOf({ tenantId: "default" })).calls;
      letLedgerGo();
      const result = await pending;
      const tree = { tenantId: "default", rootExecutionId: result.executionId };
      const query = {
        tenantId: "default",
        from: new Date(0),
        to: new Date("2100-01-01T00:00:00Z"),
      };
      const lines: string[] = [];
      for await (const record of historyRecordsOf(app.resolve(ExecutionHistoryRepository), query))
        lines.push(exportedRecordLine(record));
      const keptRecord = await app
        .resolve(ExecutionHistoryRepository)
        .findByTenantIdAndExecutionId("default", result.executionId);

      const shown = [
        whilePending,
        await app.outboundCallsOf(tree),
        await app.auditLogOf(tree),
        keptRecord?.outboundCalls,
        heard.events,
      ];
      const [row] = await app
        .resolve(OutboundCallRepository)
        .findAllByTenantIdAndRootExecutionId("default", result.executionId);
      expect(row?.fingerprint).toEqual(expect.any(String));
      expect(whilePending).toHaveLength(1);
      expect(keptRecord?.outboundCalls).toHaveLength(1);
      expect(heard.events.length).toBeGreaterThan(0);
      for (const surface of [...shown.map((value) => JSON.stringify(value)), ...lines]) {
        expect(surface).not.toContain("fingerprint");
        expect(surface).not.toContain(row?.fingerprint);
      }
    },
  );
});

/** The rival that takes the attempt over between this call's send and its completion. */
@Injectable({ deps: [StoreClock, IN_MEMORY_DATABASE, ExecutionLeaseRepository] })
class SupersedingOutboundCallRepository extends InMemoryOutboundCallRepository {
  override async markCompleted(key: EffectKey, owner: string, result: string) {
    const found = await this.findByKey(key);
    if (found !== undefined)
      await this.markPending(key, stateOf(found), {
        attempt: found.attempt + 1,
        attemptOwner: "x",
      });
    return super.markCompleted(key, owner, result, null);
  }
}

describe("#508 re-review LOW/MEDIUM6: a AttemptSuperseded attempt is logged on the instance's log", () => {
  it("with no audit log (a unit runner): the error is logged all the same, naming the newer attempt", async () => {
    const run = testUnit(ChargeOrderAction, {
      services: [SupersedingOutboundCallRepository, RecordingLogger],
    });

    // #795: the call fails with OutboundCallError.Superseded, which holds its step (#1843) — and the log says it all the same
    await expect(run({ message: { text: "order-1" } })).rejects.toMatchObject({
      code: "execution.hold.call-outcome-unknown",
      cause: {
        cause: {
          message: expect.stringMatching(/attempt 1 was answered after attempt 2/u) as unknown,
        },
      },
    });

    expect(logged).toEqual([
      expect.objectContaining({
        level: "error",
        code: "outbound-call.superseded",
        message: expect.stringContaining(
          "attempt 1 was answered after attempt 2 took its intent over",
        ),
      }),
    ]);
  });

  it('the intent can no longer be read: the newer attempt is "unknown", never a guess', async () => {
    const { log, entries } = recordingLog();
    const run = {
      frame: { execution: { executionId: "execution-1" } },
      parts: { repository: { findByKey: () => Promise.reject(new Error("fenced")) }, log },
      key: { name: "charge", tenantId: "default" },
      options: { target: "payments", operation: "charge" },
    } as never;

    await superseded(run, 1);

    expect(entries).toEqual([expect.objectContaining({ code: "outbound-call.superseded" })]);
    expect(entries[0]?.message).toContain("after a newer attempt (which one is unknown)");
    expect(entries[0]?.message).not.toContain("attempt 2");
  });
});

/** A run of call `charge` whose first call — made by this instance now — ends as `outcome`. */
function joiningRun(outcome: Promise<unknown>, isAnswered: boolean) {
  const controller = new AbortController();
  const key = { name: "charge", tenantId: "default", scopeKey: "s", idempotencyKey: "k" };
  const liveKey = "step\u0000default\u0000k\u0000charge";
  const live = new Map([[liveKey, { fingerprint: undefined, outcome, answer: { isAnswered } }]]);
  // a failed first call leaves the live calls, as its own `joinedOrMade` does; a sent one stays
  outcome.catch(() => live.delete(liveKey));
  const run = {
    parts: { live },
    key,
    frame: {
      execution: { executionId: "execution-1", signal: controller.signal, lease: undefined },
    },
    options: { target: "payments", operation: "charge" },
    idempotencyKey: "k:charge",
    answer: { isAnswered: false },
  } as never;
  return { run, signal: controller.signal };
}

/** A promise rejected with `value` as it is — what a client that throws a string gives. */
const rejectedWith = (value: unknown): Promise<never> =>
  Promise.resolve({
    then: (_: unknown, reject: (reason: unknown) => void) => {
      reject(value);
    },
  } as PromiseLike<never>);

describe("#508 re-review LOW: a joined call", () => {
  it("shares the other system's error whatever was thrown — a string too — and never makes its own call", async () => {
    const { run } = joiningRun(rejectedWith("card declined"), true);
    let isMade = false;

    const joined = joinedOrMade(run, () => {
      isMade = true;
      return Promise.reject(new Error("made"));
    });

    await expect(joined).rejects.toBe("card declined");
    expect(isMade).toBe(false);
  });

  it("makes its own call when the first ended with an error of its own (not the other system's), a string too", async () => {
    const { run } = joiningRun(rejectedWith("handed over"), false);
    const made = {
      status: OutboundCallSendStatus.Sent,
      result: 1,
      attempt: 1,
      idempotencyKey: "k",
    };

    await expect(joinedOrMade(run, () => Promise.resolve(made))).resolves.toBe(made);
  });

  it("leaves no abort listener on its step's signal once it joined", async () => {
    const first = {
      status: OutboundCallSendStatus.Sent,
      result: 1,
      attempt: 1,
      idempotencyKey: "k",
    };
    const { run, signal } = joiningRun(Promise.resolve(first), false);
    const before = getEventListeners(signal, "abort").length;

    for (let join = 0; join < 3; join += 1)
      await joinedOrMade(run, () => Promise.reject(new Error("not made")));

    expect(getEventListeners(signal, "abort")).toHaveLength(before);
  });
});

describe("#508 final check: a lease closed by an outbound call, end to end", () => {
  two(
    "A's charge frozen and its lease stalled; B's call closes A's expired lease and charges; B's sweep takes tree A over at N+1, naming A, and A's tree finishes once — one charge",
    async ({ apps, clock, leases }) => {
      const [a, b] = [instance(apps, 0), instance(apps, 1)];
      await Promise.all([a.ready(), b.ready()]);
      Object.assign(ledger, { freeze: 1 });
      const first = execute(a, SendChargeStart, charge, { threadId: "thread-a" });
      first.catch(() => undefined);
      await frozenLedger(1);
      const start = clock.now().getTime();
      // renewed at 10 s, A's lease runs to 40 s; then stalled: it expires between two sweeps (30, 60)
      await advancedTo(clock, start + seconds(10));
      leases.freeze(a);
      // the sweep at 30 s finds it held; none runs again before 60 s
      await advancedTo(clock, start + seconds(31));
      await advancedTo(clock, start + seconds(41));

      const byB = await execute(b, SendChargeStart, charge, { threadId: "thread-b" });
      await advancedTo(clock, start + seconds(61));
      const endsSeen = await ends(2);

      expect(byB.output).toEqual({ chargeId: "ch-42-1" });
      expect(gateway.calls).toHaveLength(1);
      // B's execution, then tree A, recovered: each ends once, with the one charge
      expect(endsSeen.map((seenEnd) => seenEnd.output)).toEqual([
        { chargeId: "ch-42-1" },
        { chargeId: "ch-42-1" },
      ]);
      const treeA = { tenantId: "default", rootExecutionId: "execution-1" };
      const rowsOfA = await b.auditLogOf(treeA);
      expect(rowsOfA).toContainEqual(
        expect.objectContaining({
          kind: ExecutionAuditEventKind.Takeover,
          token: 2,
          holderInstanceId: "instance-2",
          previousHolderInstanceId: "instance-1",
          previousToken: 1,
          reason: LeaseTakeoverReason.Recovered,
        }),
      );
      const rowsOfB = await b.auditLogOf({
        tenantId: "default",
        rootExecutionId: byB.executionId,
      });
      expect(rowsOfB).toContainEqual(
        expect.objectContaining({
          outcome: OutboundCallEventOutcome.LeaseClosed,
          closedLease: {
            rootExecutionId: "execution-1",
            leaseExecutionId: "execution-1",
            token: 1,
          },
        }),
      );
      expect(ledger.outbound).toEqual([
        OutboundCallSendStatus.Sent,
        OutboundCallSendStatus.Replayed,
      ]);
      leases.thaw(a);
      letLedgerGo();
      await settle();
    },
  );
});
