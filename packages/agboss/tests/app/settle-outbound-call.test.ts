/**
 * #1843 — `app.settleOutboundCall`: an operator says what became of a call of unknown outcome. Over the real
 * protocol and stores: only a pending call past its attempt's timeout, one winner of any two, the step that
 * made the call goes on or fails by the operator's word, and an answer that comes later is never lost.
 */
import { describe, expect, it, vi } from "vitest";
import { settleOutboundCallIn, type SettleSurface } from "../../src/app/settle-outbound-call.js";
import type { SettleOutboundCallRequest } from "../../src/app/settle-types.js";
import { OutboundCallError } from "../../src/core/error-families/effect-errors.js";
import { currentFrame, runInFrame } from "../../src/flow/context/frame.js";
import {
  OutboundCallEventOutcome,
  OutboundCallSendStatus,
  OutboundCallStatus,
  OutboundRecovery,
  Reconciliation,
  Ttl,
} from "../../src/index.js";
import { ActorKeyring } from "../../src/infrastructure/actor-keys.js";
import { ExecutionAuditEventKind } from "../../src/infrastructure/execution-audit-log.repository.js";
import { InMemoryExecutionAuditLogRepository } from "../../src/infrastructure/in-memory-execution-audit-log.repository.js";
import { InMemoryOutboundCallRepository } from "../../src/infrastructure/in-memory-outbound-call.repository.js";
import type { OutboundCallSettling } from "../../src/infrastructure/outbound-call-record.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { SILENT_LOG } from "../../src/infrastructure/logger.js";
import type { ObservabilityMask } from "../../src/pii/observability-mask.js";
import { hours, seconds } from "../../src/units/index.js";
import {
  lookupKeyOf,
  outboundFrame,
  rejectionOf,
  type OutboundFrame,
} from "../helpers/outbound-frame.js";

const KEYRING = new ActorKeyring({ key: "an-anonymisation-secret-of-the-test" });

/** Hides the word "secret", as a policy would. */
const MASK: ObservabilityMask = {
  value: (value) =>
    Promise.resolve(JSON.parse(JSON.stringify(value).replaceAll("secret", "[hidden]"))),
  text: (text) => text.replaceAll("secret", "[hidden]"),
  traceData: (data) => Promise.resolve(String(data).replaceAll("secret", "[hidden]")),
};

/** The command over a frame's stores, its audit log and what it logged. */
function operatorOf(frame: OutboundFrame, extra: Partial<SettleSurface> = {}) {
  const auditLog = new InMemoryExecutionAuditLogRepository(new InMemoryDatabase());
  const errors: string[] = [];
  const surface: SettleSurface = {
    outboundCalls: frame.store,
    auditLog,
    clock: frame.clock,
    log: {
      ...SILENT_LOG,
      error: (code, text) => {
        errors.push(`${code}: ${text}`);
      },
    },
    keyring: KEYRING,
    instanceId: "instance-1",
    maskOf: () => undefined,
    ...extra,
  };
  const settle = (request: Partial<SettleOutboundCallRequest> & { readonly tenantId?: string }) =>
    settleOutboundCallIn(surface, {
      id: "none",
      outcome: "executed",
      actor: { id: "ada", orgId: "bank" },
      reason: "seen in the bank's books",
      ...request,
    });
  return { settle, auditLog, errors };
}

/** The frame's one call. */
const onlyCall = async (frame: OutboundFrame) => {
  const all = await Promise.all(
    Object.values(OutboundCallStatus).map((status) =>
      frame.store.findAllByTenantIdAndStatus({ tenantId: "default", status, limit: 10 }),
    ),
  );
  const [call, ...others] = all.flatMap((page) => page.items);
  if (call === undefined || others.length > 0) throw new Error("expected one call");
  return call;
};

const unknown = OutboundRecovery.permanentLookup<{ paid: string }>(() =>
  Reconciliation.unknown("the bank does not say"),
);

/** A charge whose `send` answers as `answers` say, one after the other. */
function charge(...answers: readonly (() => Promise<{ paid: string }>)[]) {
  let sent = 0;
  const options = {
    target: "bank",
    operation: "transfer",
    request: { amount: 10 },
    recovery: unknown,
    send: () => {
      const answer = answers[sent];
      sent += 1;
      return answer === undefined ? Promise.reject(new Error("sent too often")) : answer();
    },
  };
  return { options, sent: () => sent };
}

const lost = () => Promise.reject(new Error("the connection was reset"));

/** A call left pending, its attempt's timeout passed. */
async function pendingCall(...answers: readonly (() => Promise<{ paid: string }>)[]) {
  const frame = outboundFrame();
  const { key } = await frame.keyIn("execution-1");
  const made = charge(lost, ...answers);
  await rejectionOf(frame.send(key, made.options));
  await frame.clock.advance(seconds(16));
  return { frame, key, ...made, id: (await onlyCall(frame)).idempotencyKey };
}

/** The same call, made by another execution under the same business key. */
async function sentByAnother(frame: OutboundFrame, options: ReturnType<typeof charge>["options"]) {
  const other = await frame.keyIn("execution-2");
  return frame.inFrame(other.key, async () => {
    const step = currentFrame();
    if (step === undefined) throw new Error("no frame");
    const execution = { ...step.execution, executionId: "another-execution" };
    return runInFrame({ ...step, execution }, () =>
      frame.idempotency.sendOnce({
        ...options,
        name: other.key.name,
        key: "order:42",
        timeout: seconds(15),
        ttl: hours(48),
      }),
    );
  });
}

describe("#1843: an operator settles a call of unknown outcome", () => {
  it("executed with a result: the step goes on with it, nothing is sent again", async () => {
    const { frame, key, options, sent, id } = await pendingCall();

    const settled = await operatorOf(frame).settle({
      id,
      actor: { id: "ada" },
      result: { paid: "p-1" },
    });

    expect(settled).toMatchObject({
      status: OutboundCallStatus.Completed,
      result: '{"paid":"p-1"}',
      settlement: {
        outcome: "executed",
        actor: { id: "ada" },
        reason: "seen in the bank's books",
        settledAt: frame.clock.now().toISOString(),
      },
    });
    expect("orgId" in (settled.settlement?.actor ?? {})).toBe(false);
    expect(settled.fingerprint).toBeUndefined();
    expect(settled.businessKey).toBeUndefined();
    const again = await frame.send(key, options);
    expect(again).toMatchObject({
      status: OutboundCallSendStatus.Replayed,
      result: { paid: "p-1" },
    });
    expect(sent()).toBe(1);
  });

  it("executed without a result: nothing is sent again, and the step learns that there is none", async () => {
    const { frame, key, options, sent, id } = await pendingCall();
    await operatorOf(frame).settle({ id });

    const error = await rejectionOf(frame.send(key, options));

    expect(error).toBeInstanceOf(OutboundCallError.ResultNotStored);
    expect(error).toMatchObject({ reason: "outbound-call.settled-without-result" });
    expect(sent()).toBe(1);
  });

  it("not executed: the step that made it fails so, however often it runs again", async () => {
    const { frame, key, options, sent, id } = await pendingCall();
    const settled = await operatorOf(frame).settle({ id, outcome: "not-executed" });

    expect(settled).toMatchObject({
      status: OutboundCallStatus.Failed,
      failure: { code: "outbound-call.not-executed" },
    });
    for (let run = 1; run <= 2; run += 1)
      expect(await rejectionOf(frame.send(key, options))).toBeInstanceOf(
        OutboundCallError.NotExecuted,
      );
    expect(sent()).toBe(1);
  });

  it("not executed: another execution under the same business key makes the call", async () => {
    const paid = () => Promise.resolve({ paid: "p-2" });
    const { frame, options, id } = await pendingCall(paid);
    await operatorOf(frame).settle({ id, outcome: "not-executed" });

    const outcome = await sentByAnother(frame, options);

    expect(outcome).toMatchObject({ status: OutboundCallSendStatus.Sent, attempt: 2 });
    expect((await onlyCall(frame)).settlement).toBeUndefined();
  });

  it("keeps the ended call for the call's own ttl, counted from the settlement", async () => {
    const { frame, id } = await pendingCall();
    await operatorOf(frame).settle({ id });

    const end = frame.clock.now().getTime() + hours(48);
    expect(await frame.store.deleteExpired(new Date(end - 1))).toBe(0);
    expect(await frame.store.deleteExpired(new Date(end))).toBe(1);
  });

  it("keeps a call of Ttl.Forever for good", async () => {
    const frame = outboundFrame();
    const { key } = await frame.keyIn("execution-1");
    await rejectionOf(frame.send(key, { ...charge(lost).options, ttl: Ttl.Forever }));
    await frame.clock.advance(seconds(16));
    await operatorOf(frame).settle({ id: (await onlyCall(frame)).idempotencyKey });

    expect(await frame.store.deleteExpired(new Date(8.64e15))).toBe(0);
  });
});

describe("#1843: what cannot be settled", () => {
  it("an ended call: NotPending, nothing changed, the first word stands", async () => {
    const { frame, id } = await pendingCall();
    const operator = operatorOf(frame);
    await operator.settle({ id, result: { paid: "p-1" } });
    const before = await onlyCall(frame);

    const error = await rejectionOf(operator.settle({ id, outcome: "not-executed" }));

    expect(error).toBeInstanceOf(OutboundCallError.NotPending);
    expect(error).toMatchObject({ status: "completed", idempotencyKey: id });
    expect(await onlyCall(frame)).toEqual(before);
  });

  it("an attempt that may still be answered: InFlight until its timeout has passed", async () => {
    const frame = outboundFrame();
    const { key } = await frame.keyIn("execution-1");
    await rejectionOf(frame.send(key, charge(lost).options));
    const { idempotencyKey: id } = await onlyCall(frame);
    const operator = operatorOf(frame);

    await frame.clock.advance(seconds(14));
    expect(await rejectionOf(operator.settle({ id }))).toBeInstanceOf(OutboundCallError.InFlight);
    await frame.clock.advance(seconds(1));
    expect((await operator.settle({ id })).status).toBe(OutboundCallStatus.Completed);
  });

  it("a later attempt with a longer timeout than the first one's: InFlight until its own has passed", async () => {
    const { frame, key, options, id } = await pendingCall(lost);
    const recovery = OutboundRecovery.permanentLookup<{ paid: string }>(() =>
      Reconciliation.notExecuted(),
    );
    await rejectionOf(
      frame.send(key, { ...options, recovery, timeout: seconds(60), ttl: hours(1) }),
    );
    const operator = operatorOf(frame);

    await frame.clock.advance(seconds(59));
    expect(await rejectionOf(operator.settle({ id }))).toBeInstanceOf(OutboundCallError.InFlight);
    await frame.clock.advance(seconds(1));
    await operator.settle({ id });

    const end = frame.clock.now().getTime() + hours(1);
    expect(await frame.store.deleteExpired(new Date(end - 1))).toBe(0);
    expect(await frame.store.deleteExpired(new Date(end))).toBe(1);
  });

  it("another tenant's call and no call at all: NotFound, the same error", async () => {
    const { frame, id } = await pendingCall();
    const operator = operatorOf(frame);

    for (const request of [{ id, tenantId: "acme" }, { id: "no-such-call" }])
      expect(await rejectionOf(operator.settle(request))).toBeInstanceOf(
        OutboundCallError.NotFound,
      );
    expect((await onlyCall(frame)).status).toBe(OutboundCallStatus.Pending);
  });

  it("a result of exactly 64 KB succeeds; one byte above 64 KB is PayloadTooLarge and the call stays pending", async () => {
    const { frame, id } = await pendingCall();
    const overhead = Buffer.byteLength('{"text":""}', "utf8");
    const operator = operatorOf(frame);

    const tooBig = await rejectionOf(
      operator.settle({ id, result: { text: "x".repeat(64 * 1024 - overhead + 1) } }),
    );
    expect(tooBig).toBeInstanceOf(OutboundCallError.PayloadTooLarge);
    expect(tooBig).toMatchObject({
      part: "result",
      size: 64 * 1024 + 1,
      maxPayloadSize: 64 * 1024,
    });
    expect((await onlyCall(frame)).status).toBe(OutboundCallStatus.Pending);

    const exact = await operator.settle({
      id,
      result: { text: "x".repeat(64 * 1024 - overhead) },
    });
    expect(exact.status).toBe(OutboundCallStatus.Completed);
  });

  it("a reason of exactly 2000 characters succeeds", async () => {
    const { frame, id } = await pendingCall();
    const settled = await operatorOf(frame).settle({ id, reason: "x".repeat(2000) });
    expect(settled.settlement?.reason).toHaveLength(2000);
  });

  it.each([
    ["null", null as never],
    ["string", "not-an-object" as never],
  ])("a %s request is refused before any store is read", async (_label, request) => {
    const frame = outboundFrame();
    const auditLog = new InMemoryExecutionAuditLogRepository(new InMemoryDatabase());
    const surface: SettleSurface = {
      outboundCalls: Object.create(frame.store, {
        findByTenantIdAndIdempotencyKey: {
          value: () => {
            throw new Error("a store was read");
          },
        },
      }) as SettleSurface["outboundCalls"],
      auditLog,
      clock: frame.clock,
      log: SILENT_LOG,
      keyring: KEYRING,
      instanceId: "instance-1",
      maskOf: () => undefined,
    };

    const error = await rejectionOf(settleOutboundCallIn(surface, request));

    expect(error).toMatchObject({
      code: "validation.dto-invalid",
      dto: "SettleOutboundCallRequest",
      issues: [{ path: "", reason: "the request is an object" }],
    });
  });

  it.each([
    ["id", "id", { id: " " }, "a call is named by its idempotencyKey"],
    ["id (number)", "id", { id: 123 as never }, "a call is named by its idempotencyKey"],
    ["id (control char)", "id", { id: "bad\nid" }, "a call is named by its idempotencyKey"],
    [
      "outcome",
      "outcome",
      { outcome: "maybe" as never },
      'an outcome is "executed" or "not-executed"',
    ],
    [
      "result (not-executed)",
      "result",
      { outcome: "not-executed" as const, result: { paid: "p-1" } },
      "a call that was not carried out has no result",
    ],
    ["result (bigint)", "result", { result: 1n }, "a result is plain JSON"],
    ["result (function)", "result", { result: () => 1 }, "a result is plain JSON"],
    [
      "reason (blank)",
      "reason",
      { reason: " " },
      "a reason is a non-blank text of at most 2000 characters",
    ],
    [
      "reason (too long)",
      "reason",
      { reason: "x".repeat(2001) },
      "a reason is a non-blank text of at most 2000 characters",
    ],
    [
      "actor.id (blank)",
      "actor.id",
      { actor: { id: " " } },
      "an operator is named by a non-blank id",
    ],
    [
      "actor.id (missing)",
      "actor.id",
      { actor: undefined as never },
      "an operator is named by a non-blank id",
    ],
    ["actor.id (null)", "actor", { actor: null as never }, "an actor is an object: { id, orgId? }"],
    ["remote", "remote", { remote: true } as never, undefined],
  ])(
    "a request with a wrong %s is refused before any store is read",
    async (_label, path, request, reason) => {
      const frame = outboundFrame();
      const operator = operatorOf(frame, {
        outboundCalls: Object.create(frame.store, {
          findByTenantIdAndIdempotencyKey: {
            value: () => {
              throw new Error("a store was read");
            },
          },
        }) as SettleSurface["outboundCalls"],
      });

      const error = await rejectionOf(operator.settle(request));

      expect(error).toMatchObject({
        code: "validation.dto-invalid",
        dto: "SettleOutboundCallRequest",
        issues: [
          reason === undefined
            ? expect.objectContaining({ path })
            : expect.objectContaining({ path, reason }),
        ],
      });
    },
  );
});

describe("#1843: one winner", () => {
  it("two operators at once: one is kept, the other is NotPending", async () => {
    const { frame, id } = await pendingCall();
    const operator = operatorOf(frame);

    const ends = await Promise.allSettled([
      operator.settle({ id }),
      operator.settle({ id, outcome: "not-executed" }),
    ]);

    expect(ends.filter((end) => end.status === "fulfilled")).toHaveLength(1);
    const refused = ends.find((end) => end.status === "rejected");
    expect(refused?.reason).toBeInstanceOf(OutboundCallError.NotPending);
  });

  describe("an operator's own word, said again since its answer was lost", () => {
    const WORDS = [
      ["executed with a result", { outcome: "executed", result: { paid: "p-1" } }],
      ["executed without one", { outcome: "executed" }],
      ["not executed", { outcome: "not-executed" }],
    ] as const;

    it.each(WORDS)("%s: the call as it is kept, unchanged", async (_name, word) => {
      const { frame, id } = await pendingCall();
      const readSpy = vi.spyOn(frame.store, "findByTenantIdAndIdempotencyKey");
      const settleSpy = vi.spyOn(frame.store, "settle");
      const { auditLog, settle } = operatorOf(frame);
      const first = await settle({ id, ...word });
      expect(readSpy).toHaveBeenCalledTimes(1);
      expect(settleSpy).toHaveBeenCalledTimes(1);
      const before = await onlyCall(frame);
      await frame.clock.advance(seconds(30));

      const again = await settle({ id, ...word });

      expect(settleSpy).toHaveBeenCalledTimes(1);
      expect(again).toMatchObject({ status: first.status, settlement: first.settlement });
      expect(await onlyCall(frame)).toEqual(before);
      // the first one's audit row may be lost with its answer: both say the same, of the same moment
      const [row, ...others] = await rowsOf(frame, auditLog);
      expect(others).toEqual([expect.objectContaining({ occurredAt: row?.occurredAt })]);
    });

    it.each(WORDS)(
      "%s, by a store that repeats a commit nobody heard of and answers false: settled, one audit row",
      async (_name, word) => {
        const { frame, id } = await pendingCall();
        const once = frame.store.settle.bind(frame.store);
        vi.spyOn(frame.store, "settle").mockImplementation(async (settling) => {
          await once(settling);
          return once(settling);
        });
        const { auditLog, settle } = operatorOf(frame);

        const settled = await settle({ id, ...word });

        expect(settled.settlement).toMatchObject({ outcome: word.outcome, actor: { id: "ada" } });
        expect(await rowsOf(frame, auditLog)).toHaveLength(1);
      },
    );

    it.each([
      ["another operator", { actor: { id: "bob", orgId: "bank" } }],
      ["another organisation", { actor: { id: "ada", orgId: "shop" } }],
      ["another reason", { reason: "a guess" }],
      ["another result", { result: { paid: "p-2" } }],
      ["another outcome", { outcome: "not-executed", result: undefined }],
    ] as const)("not with %s: NotPending, the first word stands", async (_name, other) => {
      const { frame, id } = await pendingCall();
      const { auditLog, settle } = operatorOf(frame);
      const saveSpy = vi.spyOn(auditLog, "save");
      const word = { id, outcome: "executed", result: { paid: "p-1" } } as const;
      await settle(word);
      const before = await onlyCall(frame);

      const error = await rejectionOf(settle({ ...word, ...other }));

      expect(error).toBeInstanceOf(OutboundCallError.NotPending);
      expect(saveSpy).toHaveBeenCalledTimes(_name === "another result" ? 2 : 1);
      expect(await onlyCall(frame)).toEqual(before);
    });

    it("not when the stored settlement has no actor (erased): NotPending", async () => {
      const { frame, id } = await pendingCall();
      const { settle } = operatorOf(frame);
      await settle({ id, outcome: "executed", result: { paid: "p-1" } });
      const [[row, stored] = []] = [...frame.database.outboundCalls];
      if (row !== undefined && stored?.settlement !== undefined) {
        frame.database.outboundCalls.set(row, {
          ...stored,
          settlement: {
            outcome: stored.settlement.outcome,
            settledAt: stored.settlement.settledAt,
          },
        });
      }
      const error = await rejectionOf(settle({ id, outcome: "executed", result: { paid: "p-1" } }));
      expect(error).toBeInstanceOf(OutboundCallError.NotPending);
    });

    it("not when status moved to Completed even if result is still undefined: NotPending", async () => {
      const { frame, id } = await pendingCall();
      const { settle } = operatorOf(frame);
      await settle({ id, outcome: "not-executed" });
      const [[row, stored] = []] = [...frame.database.outboundCalls];
      if (row !== undefined && stored !== undefined) {
        const next = { ...stored, status: OutboundCallStatus.Completed };
        Reflect.deleteProperty(next, "result");
        frame.database.outboundCalls.set(row, next);
      }

      const error = await rejectionOf(settle({ id, outcome: "not-executed" }));
      expect(error).toBeInstanceOf(OutboundCallError.NotPending);
      expect(error).toMatchObject({ status: OutboundCallStatus.Completed });
    });
  });

  it("a reconciliation that was first wins; the settlement changes nothing", async () => {
    const { frame, key, options, id } = await pendingCall();
    const { auditLog, settle } = operatorOf(frame, {
      maskOf: () => ({
        ...MASK,
        // while the operator's reason is masked, the step runs again and learns the truth
        traceData: async (data) => {
          const recovery = OutboundRecovery.permanentLookup(() =>
            Reconciliation.completed({ paid: "p-9" }),
          );
          await frame.send(key, { ...options, recovery });
          return data;
        },
      }),
    });

    const error = await rejectionOf(settle({ id, outcome: "not-executed" }));

    expect(error).toBeInstanceOf(OutboundCallError.NotPending);
    const kept = await onlyCall(frame);
    expect(kept).toMatchObject({ result: '{"paid":"p-9"}' });
    expect(kept.settlement).toBeUndefined();
    expect(await rowsOf(frame, auditLog)).toEqual([]);
  });

  it("a new attempt that was first wins: InFlight", async () => {
    /** Runs before the settlement's one write. */
    const between = { step: () => Promise.resolve() };
    class RacedRepository extends InMemoryOutboundCallRepository {
      override async settle(settling: OutboundCallSettling): Promise<boolean> {
        await between.step();
        return super.settle(settling);
      }
    }
    const frame = outboundFrame({ store: RacedRepository });
    const { key } = await frame.keyIn("execution-1");
    await rejectionOf(frame.send(key, charge(lost).options));
    await frame.clock.advance(seconds(16));
    const pending = await onlyCall(frame);
    between.step = async () => {
      const claim = { attempt: 2, attemptOwner: "another" };
      const { key: next } = await frame.keyIn("execution-2");
      expect(await frame.store.markPending(lookupKeyOf(next), pending, claim)).toBe(true);
    };

    const error = await rejectionOf(operatorOf(frame).settle({ id: pending.idempotencyKey }));

    expect(error).toBeInstanceOf(OutboundCallError.InFlight);
    expect(await onlyCall(frame)).toMatchObject({ status: "pending", attempt: 2 });
  });
});

/** The audit rows of the frame's tree. */
async function rowsOf(frame: OutboundFrame, auditLog: InMemoryExecutionAuditLogRepository) {
  const { rootExecutionId } = await onlyCall(frame);
  return auditLog.findAllByTenantIdAndRootExecutionIdOrderByOccurredAt("default", rootExecutionId);
}

describe("#1843: what is kept of an operator's word", () => {
  it("the result and the reason are masked by the call's workflow", async () => {
    const { frame, id } = await pendingCall();
    const asked: string[] = [];
    const operator = operatorOf(frame, {
      maskOf: (workflow) => {
        asked.push(workflow);
        return MASK;
      },
    });

    await operator.settle({ id, result: { paid: "secret" }, reason: "the secret was paid" });

    const kept = await onlyCall(frame);
    expect(asked).toEqual([kept.workflow]);
    expect(kept.result).toBe('{"paid":"[hidden]"}');
    expect(kept.settlement?.reason).toBe("the [hidden] was paid");
  });

  it("one audit row: the pseudonyms, the call and the outcome; no id, reason or result", async () => {
    const { frame, id } = await pendingCall();
    const { auditLog, settle } = operatorOf(frame);
    await settle({ id, result: { paid: "p-1" } });

    const rows = await rowsOf(frame, auditLog);

    expect(rows).toEqual([
      expect.objectContaining({
        kind: ExecutionAuditEventKind.OutboundCallSettled,
        settledAs: "executed",
        idempotencyKey: id,
        attempt: 1,
        holderInstanceId: "instance-1",
        actor: {
          id: KEYRING.pseudonymOf("default", "ada"),
          orgId: KEYRING.orgPseudonymOf("default", "bank"),
        },
      }),
    ]);
    expect(JSON.stringify(rows)).not.toMatch(/ada|books|p-1/u);
  });

  it("without a key for pseudonyms the row names nobody", async () => {
    const { frame, id } = await pendingCall();
    const { auditLog, settle } = operatorOf(frame, { keyring: undefined });
    await settle({ id });

    expect((await rowsOf(frame, auditLog))[0]).not.toHaveProperty("actor");
  });

  it("an audit log that fails: the settlement stands, and the loss is an error in the log", async () => {
    const { frame, id } = await pendingCall();
    const call = await onlyCall(frame);
    const loggedErrors: { code: string; text: string; subject: unknown }[] = [];
    const { settle } = operatorOf(frame, {
      auditLog: { save: () => Promise.reject(new Error("disk full: ada")) },
      log: {
        ...SILENT_LOG,
        error: (code, text, subject) => {
          loggedErrors.push({ code, text, subject });
        },
      },
    });

    expect((await settle({ id })).status).toBe(OutboundCallStatus.Completed);
    expect(loggedErrors).toEqual([
      {
        code: "audit-log.failed",
        text: `outbound call "${call.name}" (${call.operation} on ${call.target}, key ${call.idempotencyKey}) was settled as executed, but the audit log could not keep it (Error): who settled it and why is kept with the call`,
        subject: { executionId: call.executionId, tenantId: "default" },
      },
    ]);
    expect(loggedErrors[0]?.text).not.toMatch(/ada|disk/u);
  });
});

describe("#1843: the other system answers after the settlement", () => {
  /** A call whose attempt passed its timeout, still out; `answer` ends it. */
  async function stillOut() {
    const frame = outboundFrame();
    const { key } = await frame.keyIn("execution-1");
    let answer: (receipt: { paid: string }) => void = () => undefined;
    let fail: (error: Error) => void = () => undefined;
    const out = new Promise<{ paid: string }>((resolve, reject) => {
      answer = resolve;
      fail = reject;
    });
    const call = rejectionOf(
      frame.send(key, {
        ...charge(() => out).options,
        isDefiniteFailure: (error) => error instanceof RangeError,
      }),
    );
    await expect.poll(() => frame.reports.length).toBeGreaterThan(0);
    await frame.clock.advance(seconds(16));
    await call;
    return { frame, answer, fail, id: (await onlyCall(frame)).idempotencyKey };
  }

  it.each(["executed", "not-executed"] as const)(
    "settled as %s, then answered: the answer is kept, the operator's word beside it, told and logged",
    async (outcome) => {
      const { frame, answer, id } = await stillOut();
      await operatorOf(frame).settle({ id, outcome });

      answer({ paid: "p-7" });
      await expect
        .poll(() => frame.reports.at(-1)?.outcome)
        .toBe(OutboundCallEventOutcome.AnsweredAfterSettlement);

      expect(await onlyCall(frame)).toMatchObject({
        status: OutboundCallStatus.Completed,
        result: '{"paid":"p-7"}',
        settlement: { outcome },
      });
      const entry = frame.logger.entries.at(-1);
      expect(entry).toMatchObject({
        code: "outbound-call.answered-after-settlement",
        level: outcome === "executed" ? "warn" : "error",
      });
      expect(entry?.message).not.toContain("p-7");
    },
  );

  it("settled as not executed, then answered: the operator's same word again is NotPending, not a success", async () => {
    const { frame, answer, id } = await stillOut();
    const { auditLog, settle } = operatorOf(frame);
    await settle({ id, outcome: "not-executed" });
    answer({ paid: "p-7" });
    await expect
      .poll(() => frame.reports.at(-1)?.outcome)
      .toBe(OutboundCallEventOutcome.AnsweredAfterSettlement);
    const before = await onlyCall(frame);

    const error = await rejectionOf(settle({ id, outcome: "not-executed" }));

    expect(error).toBeInstanceOf(OutboundCallError.NotPending);
    expect(error).toMatchObject({ status: OutboundCallStatus.Completed });
    expect(await onlyCall(frame)).toEqual(before);
    // who settled it is in the audit log, though the first row may be lost with its answer
    const [row, ...others] = await rowsOf(frame, auditLog);
    expect(others).toEqual([expect.objectContaining({ occurredAt: row?.occurredAt })]);
  });

  it("settled as executed, then refused for certain: the operator's word is kept, told and logged as an error", async () => {
    const { frame, fail, id } = await stillOut();
    await operatorOf(frame).settle({ id });
    const settled = await onlyCall(frame);

    fail(new RangeError("declined: card 4242"));
    await expect
      .poll(() => frame.reports.at(-1)?.outcome)
      .toBe(OutboundCallEventOutcome.AnsweredAfterSettlement);

    expect(await onlyCall(frame)).toEqual(settled);
    const entry = frame.logger.entries.at(-1);
    expect(entry).toMatchObject({
      code: "outbound-call.answered-after-settlement",
      level: "error",
    });
    expect(entry?.message).not.toContain("4242");
  });

  /** The step runs again, and an operator settles its call as `outcome` while the lookup runs; the lookup then says `verdict`. */
  async function settledDuringLookup(
    outcome: "executed" | "not-executed",
    verdict: Reconciliation<{ paid: string }>,
  ) {
    const pending = await pendingCall();
    const { frame, key, options, id } = pending;
    const recovery = OutboundRecovery.permanentLookup(async () => {
      await operatorOf(frame).settle({ id, outcome });
      return verdict;
    });
    const end = await frame.send(key, { ...options, recovery }).catch((error: unknown) => error);
    return { ...pending, end, entry: frame.logger.entries.at(-1) };
  }

  it.each(["executed", "not-executed"] as const)(
    "settled as %s while a lookup runs that finds it carried out: its result is kept and used, told and logged",
    async (outcome) => {
      const found = Reconciliation.completed({ paid: "p-9" });
      const { frame, end, entry } = await settledDuringLookup(outcome, found);

      expect(end).toMatchObject({
        status: OutboundCallSendStatus.Reconciled,
        result: { paid: "p-9" },
      });
      expect(await onlyCall(frame)).toMatchObject({
        status: OutboundCallStatus.Completed,
        result: '{"paid":"p-9"}',
        settlement: { outcome },
      });
      expect(frame.reports.at(-1)?.outcome).toBe(OutboundCallEventOutcome.AnsweredAfterSettlement);
      expect(entry).toMatchObject({
        code: "outbound-call.answered-after-settlement",
        level: outcome === "executed" ? "warn" : "error",
      });
      expect(entry?.message).not.toContain("p-9");
    },
  );

  it("settled as not executed while a lookup finds it carried out: another execution under its business key sends nothing", async () => {
    const found = Reconciliation.completed({ paid: "p-9" });
    const { frame, options, sent } = await settledDuringLookup("not-executed", found);

    const outcome = await sentByAnother(frame, options);

    expect(outcome).toMatchObject({
      status: OutboundCallSendStatus.Replayed,
      result: { paid: "p-9" },
    });
    expect(sent()).toBe(1);
  });

  it.each([
    ["executed", OutboundCallError.ResultNotStored, "error"],
    ["not-executed", OutboundCallError.NotExecuted, "warn"],
  ] as const)(
    "settled as %s while a lookup runs that finds it not carried out: the word is kept, told and logged, nothing is sent",
    async (outcome, expected, level) => {
      const { frame, end, entry, sent } = await settledDuringLookup(
        outcome,
        Reconciliation.notExecuted(),
      );

      expect(end).toBeInstanceOf(expected);
      expect((await onlyCall(frame)).settlement?.outcome).toBe(outcome);
      expect(frame.reports.map((report) => report.outcome)).toContain(
        OutboundCallEventOutcome.AnsweredAfterSettlement,
      );
      expect(entry).toMatchObject({ code: "outbound-call.answered-after-settlement", level });
      expect(sent()).toBe(1);
    },
  );

  it("an answer nobody settled before is recorded as ever: Sent", async () => {
    const { frame, answer } = await stillOut();

    answer({ paid: "p-7" });
    await expect.poll(() => frame.reports.at(-1)?.outcome).toBe(OutboundCallEventOutcome.Sent);

    expect((await onlyCall(frame)).settlement).toBeUndefined();
  });
});

describe("#1843: two rows sent with one key, as a file of a version up to 0.1.3 may hold", () => {
  it("the peer's word replaces a wrong one given during the lookup, told and logged, whichever row is read first", async () => {
    const frame = outboundFrame();
    const { key } = await frame.keyIn("execution-1");
    const { options } = charge(lost);
    await rejectionOf(frame.send(key, options));
    await frame.clock.advance(seconds(16));
    const rows = frame.database.outboundCalls;
    const [[place, own] = []] = [...rows];
    if (place === undefined || own === undefined) throw new Error("expected one row");
    // the other lease's row stays pending, so a read by the sent key finds it first
    rows.set("other-lease", { ...structuredClone(own), attemptOwner: "another-attempt" });
    const { settle } = operatorOf(frame);
    const told = frame.reports.length;
    const recovery = OutboundRecovery.permanentLookup(async () => {
      // the operator's word on this very attempt, beside the other row
      rows.delete("other-lease");
      await settle({ id: own.idempotencyKey, outcome: "not-executed" });
      rows.set("other-lease", { ...structuredClone(own), attemptOwner: "another-attempt" });
      return Reconciliation.completed({ paid: "p-9" });
    });

    const outcome = await frame.send(key, { ...options, recovery });

    expect(outcome).toMatchObject({ result: { paid: "p-9" } });
    expect(rows.get(place)).toMatchObject({
      status: OutboundCallStatus.Completed,
      result: '{"paid":"p-9"}',
      settlement: { outcome: "not-executed" },
    });
    expect(frame.reports.slice(told).map((report) => report.outcome)).toContain(
      OutboundCallEventOutcome.AnsweredAfterSettlement,
    );
    expect(frame.logger.entries.map(({ code }) => code)).toContain(
      "outbound-call.answered-after-settlement",
    );
  });
});
