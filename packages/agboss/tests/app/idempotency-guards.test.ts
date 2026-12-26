/**
 * Guards inside `Idempotency` (`runOnce`, `fenced`, `sendOnce`): a step that already met a hold
 * (#1763) refuses before running or sending anything, and a step running only for its undo (#1843)
 * refuses `runOnce` and `fenced` before executing their callback.
 */
import { describe, expect, it, vi } from "vitest";
import { Idempotency } from "../../src/app/idempotency.js";
import { OutboundRecovery } from "../../src/app/outbound-recovery.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { CheckpointUnsealError, UnsealReason } from "../../src/core/unseal-error.js";
import { runInFrame } from "../../src/flow/context/frame.js";
import { keepStepHold } from "../../src/flow/context/step-hold.js";
import type {
  EffectKey,
  FencedEffectRepository,
  FencedEffectWork,
} from "../../src/infrastructure/fenced-effect.repository.js";
import type { OutboundCallRepository } from "../../src/infrastructure/outbound-call.repository.js";
import type { OutboundMasking } from "../../src/app/outbound-masking.js";
import type { Logger } from "../../src/infrastructure/logger.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { hours, seconds } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";
import { testFrame } from "../helpers/frame.js";

function idempotencyOf() {
  const effects = asFixture<FencedEffectRepository>({
    runOnce: async <TResult>(_key: EffectKey, work: FencedEffectWork<TResult>) => ({
      kind: "ran" as const,
      result: await work(),
    }),
  });
  const calls = asFixture<OutboundCallRepository>({});
  const masking = asFixture<OutboundMasking>({ requiresMask: false });
  const logger = asFixture<Logger>({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    write: vi.fn(),
  });
  return new Idempotency(effects, calls, masking, logger, new VirtualClock());
}

const heldFrame = () => {
  const spec = testFrame();
  return {
    ...spec,
    execution: {
      ...spec.execution,
      lease: {
        tenantId: "t",
        leaseExecutionId: "r",
        scopeKey: "t:r",
        token: 1,
        trustedUntil: Date.now() + 60_000,
        isYielded: false,
        assertHeld: () => undefined,
        renewNow: () => Promise.resolve(),
        enterStep: () => Promise.resolve(() => undefined),
      },
    },
  };
};

describe("Idempotency guards on held and undo steps", () => {
  it("runOnce refuses when the step already met a hold (#1763)", async () => {
    const idempotency = idempotencyOf();
    const execute = vi.fn(() => ({ ok: true }));
    const hold = new CheckpointUnsealError({ reason: UnsealReason.KeyLost });

    await expect(
      runInFrame(heldFrame(), () => {
        keepStepHold(hold);
        return idempotency.runOnce({ name: "charge", ttl: hours(1), execute });
      }),
    ).rejects.toBe(hold);
    expect(execute).not.toHaveBeenCalled();
  });

  it("runOnce refuses when the step is running only for its undo (#1843)", async () => {
    const idempotency = idempotencyOf();
    const execute = vi.fn(() => ({ ok: true }));
    const base = heldFrame();
    const undoFrame = { ...base, step: { ...base.step, isForUndo: true as const } };

    await expect(
      runInFrame(undoFrame, () => idempotency.runOnce({ name: "charge", ttl: hours(1), execute })),
    ).rejects.toBeInstanceOf(ExecutionError.CancelFenced);
    expect(execute).not.toHaveBeenCalled();
  });

  it("fenced refuses when the step already met a hold (#1763)", async () => {
    const idempotency = idempotencyOf();
    const fn = vi.fn(() => "written");
    const hold = new CheckpointUnsealError({ reason: UnsealReason.KeyLost });

    await expect(
      runInFrame(heldFrame(), () => {
        keepStepHold(hold);
        return idempotency.fenced("upsert", fn);
      }),
    ).rejects.toBe(hold);
    expect(fn).not.toHaveBeenCalled();
  });

  it("fenced refuses when the step is running only for its undo (#1843)", async () => {
    const idempotency = idempotencyOf();
    const fn = vi.fn(() => "written");
    const base = heldFrame();
    const undoFrame = { ...base, step: { ...base.step, isForUndo: true as const } };

    await expect(
      runInFrame(undoFrame, () => idempotency.fenced("upsert", fn)),
    ).rejects.toBeInstanceOf(ExecutionError.CancelFenced);
    expect(fn).not.toHaveBeenCalled();
  });

  it("sendOnce refuses when the step already met a hold (#1763)", async () => {
    const idempotency = idempotencyOf();
    const send = vi.fn(() => Promise.resolve({ ok: true }));
    const hold = new CheckpointUnsealError({ reason: UnsealReason.KeyLost });

    await expect(
      runInFrame(heldFrame(), () => {
        keepStepHold(hold);
        return idempotency.sendOnce({
          name: "pay",
          target: "stripe",
          request: {},
          timeout: seconds(5),
          ttl: hours(1),
          send,
          recovery: OutboundRecovery.replayWithin(seconds(30)),
        });
      }),
    ).rejects.toBe(hold);
    expect(send).not.toHaveBeenCalled();
  });

  it("sendOnce refuses with the hold before validating options when the step already met a hold (#1763)", async () => {
    const idempotency = idempotencyOf();
    const send = vi.fn(() => Promise.resolve({ ok: true }));
    const hold = new CheckpointUnsealError({ reason: UnsealReason.KeyLost });
    let caught: unknown;

    await expect(
      runInFrame(heldFrame(), async () => {
        keepStepHold(hold);
        caught = await idempotency
          .sendOnce({
            name: "pay",
            target: "stripe",
            request: {},
            timeout: seconds(0),
            ttl: hours(1),
            send,
            recovery: OutboundRecovery.replayWithin(seconds(30)),
          })
          .catch((error: unknown) => error);
      }),
    ).rejects.toBe(hold);
    expect(caught).toBe(hold);
    expect(send).not.toHaveBeenCalled();
  });
});
