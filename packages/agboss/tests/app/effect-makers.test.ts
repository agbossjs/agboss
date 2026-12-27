import { describe, expect, it } from "vitest";
import {
  EffectMaker,
  effectMadeBy,
  effectsOfStep,
  noteOwnEffect,
  noteReadCall,
  readCallsOf,
  type MadeEffect,
} from "../../src/flow/context/effect-makers.js";
import {
  distinctKeyed,
  keyedEffectOf,
  KeyedEffectKind,
} from "../../src/flow/context/keyed-effects.js";
import { inFenced } from "../../src/app/fenced-scope.js";
import { guardCall, inComponent } from "../../src/app/effect-guard.js";
import {
  declinedBy,
  madeBy as noteCallMadeBy,
  makerOf,
  notMade,
} from "../../src/app/outbound-call-maker.js";
import {
  assertNotUndoneCall,
  relianceFor,
  reliedUpon,
} from "../../src/app/outbound-call-reliance.js";
import { EffectUndoState, Reliance } from "../../src/infrastructure/effect-undo.js";
import { effectUndoTargetOf } from "../../src/infrastructure/effect-undo-read.js";
import { IdempotencyError } from "../../src/core/error-families/effect-errors.js";
import type { FrameSpec } from "../../src/flow/context/frame.js";
import { asFixture } from "../helpers/as-fixture.js";
import {
  currentFrame,
  inLoopFrame,
  inToolCallFrame,
  runInFrame,
} from "../../src/flow/context/frame.js";
import { foreignEffectsOf } from "../../src/flow/runtime/compensation/foreign-effects.js";
import { stepEffectsOf } from "../../src/flow/runtime/compensation/step-effects.js";
import type { StepDescriptor } from "../../src/flow/context/execution-context.js";
import {
  InMemoryOutboundCallRepository,
  OutboundCallStatus,
  OutboundRecovery,
  type OutboundCallRecord,
  type OutboundCallReliance,
} from "../../src/index.js";
import type { EffectKey } from "../../src/stores/index.js";
import type { RelianceRequest } from "../../src/infrastructure/effect-undo.js";
import {
  FakeGatewayFault,
  FakePaymentGateway,
} from "../../src/testing/gateway/fake-payment-gateway.js";
import { days, hours, seconds } from "../../src/units/index.js";
import {
  byReference,
  gatewayCharge,
  outboundFrame,
  type GatewayChargeRequest,
  type GatewayPaymentReceipt,
  type KeyedLease,
  type OutboundFrame,
  type OutboundSendCase,
} from "../helpers/outbound-frame.js";

/**
 * Whose effect a step notes for a call under a business key (#1621): the execution that made its last attempt, not the one that
 * recorded it. The case nobody can answer says so.
 */

const A = "execution-a";
const B = "execution-b";

type Charge = OutboundSendCase<GatewayChargeRequest, GatewayPaymentReceipt>;

/** One order charged by several executions over the same stores. */
function shop(options: Parameters<typeof outboundFrame>[0] = {}) {
  const frame: OutboundFrame = outboundFrame(options);
  const gateway = new FakePaymentGateway({ clock: frame.clock });
  const keys = new Map<string, KeyedLease>();
  /** `work` in a new pass of `executionId`'s step; what the step noted, however the work ended. */
  const inStep = async (
    executionId: string,
    work: () => Promise<unknown>,
  ): Promise<{ readonly effects: readonly MadeEffect[]; readonly step: StepDescriptor }> => {
    const keyed = keys.get(executionId) ?? (await frame.keyIn(executionId));
    keys.set(executionId, keyed);
    return frame.inFrame(keyed.key, async () => {
      const at = currentFrame();
      if (at === undefined) throw new Error("no frame");
      const step = { ...at.step };
      const own = { ...at, execution: { ...at.execution, executionId }, step };
      await runInFrame(own, work).catch(() => undefined);
      const effects = effectsOfStep(step).map(({ name, maker, executionId: by }) => ({
        ...{ name, maker },
        ...(by === undefined ? {} : { executionId: by }),
      }));
      return { effects, step };
    });
  };
  const send = (extra: Partial<Charge>) =>
    frame.idempotency.sendOnce({
      timeout: seconds(15),
      ttl: days(2),
      onUnknown: "fail",
      ...gatewayCharge(gateway, extra),
      name: "charge",
      key: "order:42",
    });
  const charge = async (executionId: string, extra: Partial<Charge> = {}) =>
    (await inStep(executionId, () => send(extra))).effects;
  /** The pass of `executionId` is over: its lease is free, and its next call is a new pass's. */
  const over = async (executionId: string): Promise<void> => {
    const keyed = keys.get(executionId);
    if (keyed === undefined) throw new Error(`${executionId} has no pass`);
    await frame.leases.release(keyed.lease);
    keys.delete(executionId);
  };
  return { ...frame, gateway, charge, send, inStep, over };
}

const own: MadeEffect = { name: "charge", maker: EffectMaker.Own };
const madeBy = (executionId: string): MadeEffect => ({
  name: "charge",
  maker: EffectMaker.Other,
  executionId,
});
const unknown: MadeEffect = { name: "charge", maker: EffectMaker.Unknown };

const byKeyReplay = { recovery: OutboundRecovery.replayWithin(hours(24)) };
const declined = { isDefiniteFailure: () => true };

/** Reads a completed attempt as a version that mints a bare owner id left it. */
class EarlierOwners extends InMemoryOutboundCallRepository {
  private readonly bare = new Map<string, string>();

  private earlier(found: OutboundCallRecord): OutboundCallRecord {
    if (found.status !== OutboundCallStatus.Completed) return found;
    const attemptOwner = this.bare.get(found.attemptOwner) ?? crypto.randomUUID();
    this.bare.set(found.attemptOwner, attemptOwner);
    return { ...found, attemptOwner };
  }

  override async findByKey(key: EffectKey): Promise<OutboundCallRecord | undefined> {
    const found = await super.findByKey(key);
    return found && this.earlier(found);
  }

  override async relyOn(key: EffectKey, request: RelianceRequest): Promise<OutboundCallReliance> {
    const answer = await super.relyOn(key, request);
    return "record" in answer ? { ...answer, record: this.earlier(answer.record) } : answer;
  }
}

describe("sendOnce: whose the effect is", () => {
  it("a tool call's payment is noted as the visit's that made the call", async () => {
    const { inStep, send } = shop();
    const turn = { toolLoopIteration: 1, validationAttempts: 0 };
    const { effects } = await inStep(A, () =>
      inLoopFrame(turn, () => inToolCallFrame("call-1", {}, () => send({}))),
    );
    expect(effects).toEqual([own]);
  });

  it("the sender's; its own replay's; another execution's, for the one it is replayed to", async () => {
    const { charge } = shop();
    expect(await charge(A)).toEqual([own]);
    expect(await charge(A)).toEqual([own]);
    expect(await charge(B)).toEqual([madeBy(A)]);
  });

  it("nobody's when the other system certainly refused; then the next sender's, on both sides", async () => {
    const { charge, gateway } = shop();
    gateway.injectFault(FakeGatewayFault.FailBeforeProcessing);
    expect(await charge(A, declined)).toEqual([]);
    expect(await charge(B)).toEqual([own]);
    expect(await charge(B)).toEqual([own]);
    expect(await charge(A)).toEqual([madeBy(B)]);
  });

  it("the sender's when the answer was lost, and the reconciled one is still that sender's", async () => {
    const { charge, gateway, over } = shop();
    gateway.injectFault(FakeGatewayFault.AnswerThenDrop);
    expect(await charge(A)).toEqual([own]);
    await over(A);
    const lookup = { recovery: OutboundRecovery.permanentLookup(byReference(gateway)) };
    expect(await charge(B, lookup)).toEqual([madeBy(A)]);
    expect(await charge(A, lookup)).toEqual([own]);
  });

  it("its own when it sends its own lost attempt again on the replay of the key", async () => {
    const { charge, gateway } = shop();
    gateway.injectFault(FakeGatewayFault.AnswerThenDrop);
    expect(await charge(B, byKeyReplay)).toEqual([own]);
    expect(await charge(B, byKeyReplay)).toEqual([own]);
    expect(await charge(B)).toEqual([own]);
    expect(await charge(A)).toEqual([madeBy(B)]);
  });

  it("not known when it sends another's lost attempt again on the replay of the key, on both sides", async () => {
    const { charge, gateway, over } = shop();
    gateway.injectFault(FakeGatewayFault.AnswerThenDrop);
    await charge(A, byKeyReplay);
    await over(A);
    expect(await charge(B, byKeyReplay)).toEqual([unknown]);
    expect(await charge(B)).toEqual([unknown]);
    expect(await charge(A)).toEqual([unknown]);
  });

  it("not known for a later attempt an earlier version sent; the first attempt is its recorder's", async () => {
    const first = shop({ store: EarlierOwners });
    await first.charge(A);
    expect(await first.charge(B)).toEqual([madeBy(A)]);

    const second = shop({ store: EarlierOwners });
    second.gateway.injectFault(FakeGatewayFault.FailBeforeProcessing);
    await second.charge(A, declined);
    await second.charge(B);
    expect(await second.charge(B)).toEqual([unknown]);
  });

  it("the first call's for one that joins it, also when the first is itself a replay", async () => {
    const { send, inStep, charge } = shop();
    await charge(A);
    const { effects, step } = await inStep(B, () => Promise.all([send({}), send({})]));
    expect(effects).toEqual([madeBy(A), madeBy(A)]);
    expect(foreignEffectsOf(step)).toEqual({
      own: [],
      others: [{ name: "charge", executionId: A }],
    });
  });
});

describe("runOnce and fenced: whose the effect is", () => {
  const write =
    ({ idempotency }: Pick<OutboundFrame, "idempotency">, key?: string) =>
    () => {
      const work = { name: "book", ttl: days(2), execute: () => ({ booked: true }) };
      return key === undefined
        ? idempotency.runOnce(work)
        : idempotency.runOnce({ ...work, key, fingerprint: { key } });
    };

  it("the writer's, and another execution's for the one it is replayed to", async () => {
    const at = shop();
    const book = { name: "book", maker: EffectMaker.Own };
    expect((await at.inStep(A, write(at, "seat:1"))).effects).toEqual([book]);
    expect((await at.inStep(A, write(at, "seat:1"))).effects).toEqual([book]);
    expect((await at.inStep(B, write(at, "seat:1"))).effects).toEqual([
      { name: "book", maker: EffectMaker.Other, executionId: A },
    ]);
    expect((await at.inStep(B, write(at))).effects).toEqual([book]);
  });

  it("a fenced write is the step's own", async () => {
    const at = shop();
    const { effects } = await at.inStep(B, () =>
      at.idempotency.fenced("label", () => Promise.resolve(1)),
    );
    expect(effects).toEqual([{ name: "label", maker: EffectMaker.Own }]);
  });
});

describe("fenced-scope, effect-makers, keyed-effects, outbound-call-maker, outbound-call-reliance units", () => {
  it("inFenced opens a fenced effect scope and notes own effect only when a frame exists", () => {
    expect(() =>
      inComponent("c", "idempotent", () =>
        inFenced("write-x", () => {
          guardCall({ service: "svc", effect: "writes-idempotent" });
          return 42;
        }),
      ),
    ).not.toThrow();
    expect(() => {
      noteOwnEffect(undefined, "x");
    }).not.toThrow();
    const step = asFixture<StepDescriptor>({ nodeId: "n", visitNumber: 1, idempotencyKey: "k" });
    expect(readCallsOf(step).size).toBe(0);
    noteReadCall(step, "call-1");
    expect([...readCallsOf(step)]).toStrictEqual(["call-1"]);

    expect(
      effectMadeBy(asFixture<FrameSpec>({ execution: { executionId: "e-1" } }), "c", undefined),
    ).toStrictEqual({
      name: "c",
      maker: EffectMaker.Unknown,
    });
  });

  it("keyedEffectOf omits undefined fields and distinctKeyed keeps made before declined without duplicating", () => {
    const bareKey = asFixture<Parameters<typeof keyedEffectOf>[0]>({
      name: "charge",
      businessKey: "bk",
      expiresAt: null,
    });
    expect(keyedEffectOf(bareKey, KeyedEffectKind.Call, undefined)).toStrictEqual({
      kind: KeyedEffectKind.Call,
      name: "charge",
      businessKey: "bk",
      expiresAt: null,
    });
    const fullKey = asFixture<Parameters<typeof keyedEffectOf>[0]>({
      name: "charge",
      businessKey: "bk",
      previousBusinessKey: "old-bk",
      businessKeyHash: "h1",
      expiresAt: new Date("2026-01-01T00:00:00.000Z"),
    });
    const made = keyedEffectOf(fullKey, KeyedEffectKind.Call, "m1", {
      nodeId: "pay",
      visitNumber: 2,
    });
    expect(made).toStrictEqual({
      kind: KeyedEffectKind.Call,
      name: "charge",
      businessKey: "bk",
      previousBusinessKey: "old-bk",
      businessKeyHash: "h1",
      maker: "m1",
      madeBy: { nodeId: "pay", visitNumber: 2 },
      expiresAt: "2026-01-01T00:00:00.000Z",
    });
    if (made === undefined) throw new Error("expected keyed");
    const declinedOne = { ...made, isDeclined: true as const };
    const declinedOnly = { ...made, name: "other", isDeclined: true as const };
    expect(distinctKeyed([made, declinedOne, declinedOnly])).toStrictEqual([made, declinedOnly]);
    expect(distinctKeyed([declinedOnly, made])).toStrictEqual([made, declinedOnly]);
  });

  it("outbound-call-maker handles unkeyed calls, declined calls, and notMade without a prior note", () => {
    const step = asFixture<StepDescriptor>({ nodeId: "pay", visitNumber: 1, idempotencyKey: "k" });
    const answer: { made?: unknown; declined?: unknown } = {};
    const unkeyedRun = asFixture<Parameters<typeof declinedBy>[0]>({
      key: { name: "charge", expiresAt: null },
      frame: { execution: { executionId: "e-1" }, step },
      answer,
    });
    expect(makerOf(unkeyedRun, asFixture<OutboundCallRecord>({ attemptOwner: "o-1" }))).toBe("e-1");
    expect(() => {
      notMade(unkeyedRun);
      declinedBy(unkeyedRun, "o-1");
    }).not.toThrow();
    expect(answer.declined).toBeUndefined();

    const keyedRun = asFixture<Parameters<typeof declinedBy>[0]>({
      key: {
        name: "charge",
        businessKey: "bk",
        businessKeyHash: "h1",
        expiresAt: null,
        origin: { executionId: "e-1", nodeId: "pay", visitNumber: 1 },
      },
      frame: { execution: { executionId: "e-1" }, step },
      answer,
    });
    noteCallMadeBy(keyedRun, {
      by: undefined,
      attemptOwner: "o-unknown",
      step: { nodeId: "other", visitNumber: 2 },
    });
    expect(stepEffectsOf(step)?.keyed[0]?.madeBy).toBeUndefined();
    noteCallMadeBy(keyedRun, {
      by: "e-2",
      attemptOwner: "o-2",
      step: { nodeId: "other", visitNumber: 2 },
    });
    expect(effectsOfStep(step)).toStrictEqual([
      { name: "charge", maker: EffectMaker.Other, executionId: "e-2" },
    ]);
    expect(stepEffectsOf(step)?.keyed[0]?.madeBy).toBeUndefined();
    noteCallMadeBy(keyedRun, {
      by: "e-1",
      attemptOwner: "o-1",
      step: { nodeId: "other", visitNumber: 2 },
    });
    expect(stepEffectsOf(step)?.keyed[0]?.madeBy).toStrictEqual({
      nodeId: "other",
      visitNumber: 2,
    });
    declinedBy(keyedRun, "o-1");
    expect(answer.declined).toStrictEqual({ by: "e-1", attemptOwner: "o-1" });
    expect(effectsOfStep(step)).toStrictEqual([]);
  });

  it("outbound-call-reliance refuses undone calls, determines reliance, and takes back notes on missing/mismatched records", async () => {
    const step = asFixture<StepDescriptor>({ nodeId: "pay", visitNumber: 1, idempotencyKey: "k" });
    const answer: { made?: { takenBack: () => void } } = {};
    const key = {
      name: "charge",
      businessKey: "bk",
      businessKeyHash: "h1",
      origin: { executionId: "e-1", nodeId: "pay", visitNumber: 1 },
    };
    const relyOn = async () =>
      asFixture<
        Awaited<ReturnType<Parameters<typeof reliedUpon>[0]["parts"]["repository"]["relyOn"]>>
      >({
        reliance: Reliance.Missing,
      });
    const run = asFixture<Parameters<typeof reliedUpon>[0]>({
      key,
      frame: { execution: { executionId: "e-1" }, step },
      answer,
      parts: { repository: { relyOn } },
    });

    let caught: unknown;
    try {
      assertNotUndoneCall(
        run,
        asFixture<OutboundCallRecord>({
          undoState: EffectUndoState.Refused,
          status: OutboundCallStatus.Failed,
          attempt: 1,
          executionId: "e-2",
          attemptOwner: "o-2",
        }),
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(IdempotencyError.EffectUndone);
    expect(caught).toMatchObject({ effect: "charge", businessKeyHash: "h1" });
    expect(effectUndoTargetOf(caught)).toStrictEqual({ kind: "outbound", key });

    expect(() => {
      assertNotUndoneCall(
        run,
        asFixture<OutboundCallRecord>({
          undoState: EffectUndoState.Begun,
          status: OutboundCallStatus.Completed,
          attempt: 1,
          executionId: "e-2",
          attemptOwner: "o-2",
        }),
      );
    }).toThrow(IdempotencyError.EffectUndone);
    expect(() => {
      assertNotUndoneCall(
        run,
        asFixture<OutboundCallRecord>({
          undoState: EffectUndoState.Refused,
          status: OutboundCallStatus.Completed,
          attempt: 1,
          executionId: "e-1",
          attemptOwner: "o-1",
        }),
      );
    }).toThrow(IdempotencyError.EffectUndone);
    expect(() => {
      assertNotUndoneCall(
        run,
        asFixture<OutboundCallRecord>({
          undoState: EffectUndoState.Refused,
          status: OutboundCallStatus.Completed,
          attempt: 1,
          executionId: "e-2",
          attemptOwner: "o-2",
        }),
      );
    }).not.toThrow();

    expect(
      relianceFor(
        asFixture<Parameters<typeof relianceFor>[0]>({
          ...run,
          key: { ...key, businessKey: undefined },
        }),
        {
          by: "e-2",
          attemptOwner: "o-2",
        },
      ),
    ).toBeUndefined();
    expect(
      relianceFor(
        asFixture<Parameters<typeof relianceFor>[0]>({
          ...run,
          key: { ...key, isCompensation: true },
        }),
        {
          by: "e-1",
          attemptOwner: "o-1",
          step: { nodeId: "other", visitNumber: 2 },
        },
      ),
    ).toBeUndefined();
    expect(
      relianceFor(run, {
        by: "e-1",
        attemptOwner: "o-1",
        step: { nodeId: "other", visitNumber: 2 },
      }),
    ).toStrictEqual({ isOwnExecution: true });
    expect(relianceFor(run, { by: "e-1", attemptOwner: "o-1" })).toBeUndefined();

    let takenBackCount = 0;
    answer.made = {
      takenBack: () => {
        takenBackCount += 1;
      },
    };
    expect(await reliedUpon(run, "o-1", {})).toBeUndefined();
    expect(takenBackCount).toBe(1);

    answer.made = {
      takenBack: () => {
        takenBackCount += 1;
      },
    };
    const wrongOwnerRun = asFixture<Parameters<typeof reliedUpon>[0]>({
      ...run,
      parts: {
        repository: {
          relyOn: () =>
            Promise.resolve({
              reliance: Reliance.Relied,
              record: { status: OutboundCallStatus.Completed, attemptOwner: "other" },
            }),
        },
      },
    });
    expect(await reliedUpon(wrongOwnerRun, "o-1", {})).toBeUndefined();
    expect(takenBackCount).toBe(2);

    answer.made = {
      takenBack: () => {
        takenBackCount += 1;
      },
    };
    const wrongStatusRun = asFixture<Parameters<typeof reliedUpon>[0]>({
      ...run,
      parts: {
        repository: {
          relyOn: () =>
            Promise.resolve({
              reliance: Reliance.Relied,
              record: { status: OutboundCallStatus.Pending, attemptOwner: "o-1" },
            }),
        },
      },
    });
    expect(await reliedUpon(wrongStatusRun, "o-1", {})).toBeUndefined();
    expect(takenBackCount).toBe(3);

    let undoneErr: unknown;
    const undoneRun = asFixture<Parameters<typeof reliedUpon>[0]>({
      ...run,
      parts: {
        repository: {
          relyOn: () => Promise.resolve({ reliance: Reliance.Undone }),
        },
      },
    });
    answer.made = {
      takenBack: () => {
        takenBackCount += 1;
      },
    };
    try {
      await reliedUpon(undoneRun, "o-1", {});
    } catch (error) {
      undoneErr = error;
    }
    expect(undoneErr).toBeInstanceOf(IdempotencyError.EffectUndone);
    expect(takenBackCount).toBe(4);
  });
});
