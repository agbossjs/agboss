import { describe, expect, it } from "vitest";
import {
  EffectMaker,
  effectsOfStep,
  type MadeEffect,
} from "../../src/flow/context/effect-makers.js";
import {
  currentFrame,
  inLoopFrame,
  inToolCallFrame,
  runInFrame,
} from "../../src/flow/context/frame.js";
import { foreignEffectsOf } from "../../src/flow/runtime/compensation/foreign-effects.js";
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
