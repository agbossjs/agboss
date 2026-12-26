/**
 * #1843 — which ends of a call leave its step held: every one after the request left that does not say what became of it
 * — a store that did not write the end, a newer attempt, a send still out when its tool gave up — and none before it left,
 * nor when the whole execution ends or is handed over: whoever takes the tree finds the intent pending, and asks.
 */
import { describe, expect, it, vi } from "vitest";
import { holdErrorOf } from "../../src/app/hold-reason.js";
import { ExecutionLeaseLostError } from "../../src/app/lease-lost.js";
import { ExecutionCancelledError } from "../../src/core/errors.js";
import { currentFrame, inToolCallFrame, runInFrame } from "../../src/flow/context/frame.js";
import { CallOutcomeUnknownError } from "../../src/flow/runtime/hold-errors.js";
import {
  InMemoryOutboundCallRepository,
  OutboundCallError,
  OutboundRecovery,
  Reconciliation,
  Ttl,
  type IdempotencySendOptions,
} from "../../src/index.js";
import { OutboundCallStatus } from "../../src/infrastructure/outbound-call-status.js";
import { hours, seconds } from "../../src/units/index.js";
import { PrimaryPay } from "./fixtures/unknown-call.workflow.js";
import { byHand } from "../helpers/by-hand.js";
import { outboundFrame, rejectionOf, type OutboundFrame } from "../helpers/outbound-frame.js";
import type { EffectKey } from "../../src/stores/index.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import type { ExecutionLease } from "../../src/infrastructure/execution-lease.repository.js";

const REQUEST = { amount: 10 };
const recovery = OutboundRecovery.permanentLookup<{ id: string }>(() =>
  Reconciliation.unknown("the bank cannot say"),
);
const timeout = seconds(15);
const payment = (
  key: EffectKey,
  send: () => Promise<{ id: string }>,
  extra: { readonly isDefiniteFailure?: () => boolean; readonly onUnknown?: "hold" | "fail" } = {},
): IdempotencySendOptions<typeof REQUEST, { id: string }> => ({
  ...{ name: key.name, key: "order:42", target: "bank", operation: "pay", request: REQUEST },
  ...{ timeout, ttl: Ttl.Forever, recovery, send, ...extra },
});

/** What the step ends with when its component swallows whatever the call threw. */
async function endOf(run: OutboundFrame, key: EffectKey, call: () => Promise<unknown>) {
  return run
    .inFrame(key, async () => {
      await call().catch(() => undefined);
      return "went on";
    })
    .catch((error: unknown) => error);
}
const reset = () => Promise.reject(new Error("socket hang up"));

describe("#1843: ends of a call that hold its step, whoever caught the error", () => {
  it("an answer of unknown outcome: the call is named by the key it was sent with", async () => {
    const run = outboundFrame();
    const { key } = await run.keyIn("execution-1");

    const end = await endOf(run, key, () => run.idempotency.sendOnce(payment(key, reset)));

    expect(end).toBeInstanceOf(CallOutcomeUnknownError);
    const pending = (
      await run.store.findAllByTenantIdAndStatus({
        tenantId: "default",
        status: OutboundCallStatus.Pending,
      })
    ).items;
    expect(end).toMatchObject({
      calls: [{ name: key.name, callId: pending[0]?.idempotencyKey }],
    });
  });

  it("the store refused for certain to write that it was carried out", async () => {
    class Refusing extends InMemoryOutboundCallRepository {
      override markCompleted(): Promise<boolean> {
        return Promise.reject(new Error("the disk is full"));
      }
    }
    const run = outboundFrame({ store: Refusing });
    const { key } = await run.keyIn("execution-1");

    const end = await endOf(run, key, () =>
      run.idempotency.sendOnce(payment(key, () => Promise.resolve({ id: "p-1" }))),
    );

    expect(end).toBeInstanceOf(CallOutcomeUnknownError);
  });

  it("the store refused for certain to write that it failed", async () => {
    class Refusing extends InMemoryOutboundCallRepository {
      override markFailed(): Promise<boolean> {
        return Promise.reject(new Error("the disk is full"));
      }
    }
    const run = outboundFrame({ store: Refusing });
    const { key } = await run.keyIn("execution-1");
    const call = payment(key, reset, { isDefiniteFailure: () => true });

    expect(await endOf(run, key, () => run.idempotency.sendOnce(call))).toBeInstanceOf(
      CallOutcomeUnknownError,
    );
  });

  it("a newer attempt took the call over while it was out: nobody knows yet what became of that one", async () => {
    class Moved extends InMemoryOutboundCallRepository {
      override markCompleted(): Promise<boolean> {
        return Promise.resolve(false);
      }
    }
    const run = outboundFrame({ store: Moved });
    const { key } = await run.keyIn("execution-1");
    let thrown: unknown;

    const end = await endOf(run, key, () =>
      run.idempotency
        .sendOnce(payment(key, () => Promise.resolve({ id: "p-1" })))
        .catch((error: unknown) => {
          thrown = error;
          throw error;
        }),
    );

    expect(thrown).toBeInstanceOf(OutboundCallError.Superseded);
    expect(end).toBeInstanceOf(CallOutcomeUnknownError);
  });

  it("another call of the step is out meanwhile: its answer is kept, and only the first one holds the step", async () => {
    const run = outboundFrame();
    const { key } = await run.keyIn("execution-1");
    const answer = byHand<{ id: string }>();
    const parallel = { ...payment(key, () => answer.promise), key: "order:43" };

    const end = await endOf(run, key, async () => {
      const second = run.idempotency.sendOnce(parallel);
      await run.idempotency.sendOnce(payment(key, reset)).catch(() => undefined);
      answer.resolve({ id: "p-2" });
      expect(await second).toMatchObject({ result: { id: "p-2" } });
    });

    expect(end).toMatchObject({ calls: [{ name: key.name }] });
    const { items } = await run.store.findAllByTenantIdAndStatus({
      tenantId: "default",
      status: OutboundCallStatus.Completed,
    });
    expect(items).toMatchObject([{ result: '{"id":"p-2"}' }]);
  });

  for (const isDeaf of [false, true])
    it(`a tool call that gave up while its send ${isDeaf ? "goes on, deaf to the abort" : "rejects on the abort"}`, async () => {
      const run = outboundFrame();
      const { key } = await run.keyIn("execution-1");
      const tool = new AbortController();
      const left = byHand<undefined>();
      const answer = byHand<{ id: string }>();
      const send = (): Promise<{ id: string }> => {
        left.resolve(undefined);
        if (!isDeaf)
          tool.signal.addEventListener("abort", () => {
            answer.reject(new Error("aborted"));
          });
        return answer.promise;
      };

      const end = await run
        .inFrame(key, async () => {
          const gaveUp = await inToolCallFrame(
            "call-1",
            {},
            async () => {
              const frame = currentFrame();
              const late = run.idempotency.sendOnce(payment(key, send)).catch(() => undefined);
              await left.promise;
              tool.abort(new Error("the tool's time is over"));
              if (!isDeaf) await late;
              expect(frame?.execution.signal.aborted).toBe(true);
              throw new Error("the tool's time is over");
            },
            tool.signal,
          ).catch((error: unknown) => error);
          // the tool's own error is not what the model reads
          expect(holdErrorOf(gaveUp)).toBeInstanceOf(CallOutcomeUnknownError);
          return "went on";
        })
        .catch((error: unknown) => error);

      expect(end).toBeInstanceOf(CallOutcomeUnknownError);
      answer.resolve({ id: "p-1" });
    });
});

describe("#1843: ends of a call that hold nothing", () => {
  it("an error before the request left", async () => {
    const run = outboundFrame({
      assertHeld: () => {
        throw new Error("refused before the send");
      },
    });
    const { key } = await run.keyIn("execution-1");
    let sent = 0;
    const call = payment(key, () => {
      sent += 1;
      return Promise.resolve({ id: "p-1" });
    });

    expect(await endOf(run, key, () => run.idempotency.sendOnce(call))).toBe("went on");
    expect(sent).toBe(0);
  });

  it("a failure for certain, recorded", async () => {
    const run = outboundFrame();
    const { key } = await run.keyIn("execution-1");
    const call = payment(key, reset, { isDefiniteFailure: () => true });

    expect(await endOf(run, key, () => run.idempotency.sendOnce(call))).toBe("went on");
  });

  it("onUnknown: fail", async () => {
    const run = outboundFrame();
    const { key } = await run.keyIn("execution-1");
    const call = payment(key, reset, { onUnknown: "fail" });

    expect(await endOf(run, key, () => run.idempotency.sendOnce(call))).toBe("went on");
  });

  it("an onUnknown that is neither word is refused, nothing sent", async () => {
    const run = outboundFrame();
    const { key } = await run.keyIn("execution-1");
    const call = { ...payment(key, reset), onUnknown: "ignore" as never };

    await expect(run.inFrame(key, () => run.idempotency.sendOnce(call))).rejects.toMatchObject({
      message: expect.stringContaining("Idempotency.sendOnce: onUnknown"),
    });
  });

  it("the whole execution ended while it was out: it ends its own way, the intent stays pending for the next holder", async () => {
    const execution = new AbortController();
    const run = outboundFrame({ signal: execution.signal });
    const { key } = await run.keyIn("execution-1");
    const lost = new ExecutionLeaseLostError({ rootExecutionId: "execution-1" });
    const send = () => {
      execution.abort(lost);
      return Promise.reject(new Error("aborted"));
    };

    const end = await rejectionOf(
      run.inFrame(key, async () => {
        await run.idempotency.sendOnce(payment(key, send)).catch(() => undefined);
        throw lost;
      }),
    );

    expect(end).toBe(lost);
    const page = await run.store.findAllByTenantIdAndStatus({
      tenantId: "default",
      status: OutboundCallStatus.Pending,
    });
    expect(page.items).toHaveLength(1);
  });
});

describe("#1843: a second attempt that never left says nothing of the first one", () => {
  const replaying = OutboundRecovery.replayWithin(hours(72));

  /** The bank keeps the key: the call is sent again on its replay, but the store does not move the intent on. */
  async function endAfterSecond(markPending: () => Promise<boolean>) {
    const state = { isRefusing: false };
    class Refusing extends InMemoryOutboundCallRepository {
      override markPending(
        ...asked: Parameters<InMemoryOutboundCallRepository["markPending"]>
      ): Promise<boolean> {
        return state.isRefusing ? markPending() : super.markPending(...asked);
      }
    }
    const run = outboundFrame({ store: Refusing });
    const { key } = await run.keyIn("execution-1");
    const send = vi.fn(reset);
    const call = { ...payment(key, send), ttl: hours(96), recovery: replaying };
    const end = await endOf(run, key, async () => {
      await run.idempotency.sendOnce(call).catch(() => undefined);
      state.isRefusing = true;
      await run.idempotency.sendOnce(call);
    });
    return { end, sent: send.mock.calls.length };
  }

  it("the store refused for certain to record the second: the step is held for the first", async () => {
    const { end, sent } = await endAfterSecond(() => Promise.reject(new Error("the disk is full")));

    expect(sent).toBe(1);
    expect(end).toBeInstanceOf(CallOutcomeUnknownError);
  });

  it("another call moved the intent first: the step is held for the first", async () => {
    const { end, sent } = await endAfterSecond(() => Promise.resolve(false));

    expect(sent).toBe(1);
    expect(end).toBeInstanceOf(CallOutcomeUnknownError);
  });
});

describe("#1843: a second attempt that never left, after a lookup said the first one was not carried out", () => {
  it("the store refused for certain to record it: nothing is in doubt, the step fails with that error", async () => {
    const state = { isRefusing: false };
    class Refusing extends InMemoryOutboundCallRepository {
      override markPending(
        ...asked: Parameters<InMemoryOutboundCallRepository["markPending"]>
      ): Promise<boolean> {
        return state.isRefusing
          ? Promise.reject(new Error("the disk is full"))
          : super.markPending(...asked);
      }
    }
    const run = outboundFrame({ store: Refusing });
    const { key } = await run.keyIn("execution-1");
    const lookedUp = OutboundRecovery.permanentLookup<{ id: string }>(() =>
      Reconciliation.notExecuted(),
    );

    const end = await endOf(run, key, async () => {
      await run.idempotency.sendOnce(payment(key, reset)).catch(() => undefined);
      state.isRefusing = true;
      await run.idempotency.sendOnce({ ...payment(key, reset), recovery: lookedUp });
    });

    expect(end).toBe("went on");
  });
});

describe("#1843: a late answer to the call the step is held for", () => {
  /** The tree is held, and another instance took its lease since, as the look of the hold policy does. */
  async function heldAndTaken(run: OutboundFrame, lease: ExecutionLease): Promise<void> {
    const tree = { tenantId: "default", rootExecutionId: "execution-1" };
    await run.leases.raiseFrameworkHold(tree, { reason: HoldReason.EffectOutcomeUnknown });
    await run.leases.release(lease);
    await run.keyIn("execution-1");
  }

  it("is kept although the execution was cancelled and its step still waits for the answer", async () => {
    const execution = new AbortController();
    const run = outboundFrame({ signal: execution.signal });
    const { key, lease } = await run.keyIn("execution-1");
    const answer = byHand<{ id: string }>();
    const send = vi.fn(() => answer.promise);
    const ended = endOf(run, key, () => run.idempotency.sendOnce(payment(key, send)));
    await vi.waitFor(() => {
      expect(send).toHaveBeenCalledOnce();
    });
    execution.abort(new ExecutionCancelledError({ message: "cancelled" }));
    await heldAndTaken(run, lease);

    answer.resolve({ id: "p-late" });
    await ended;

    const { items } = await run.store.findAllByTenantIdAndStatus({
      tenantId: "default",
      status: OutboundCallStatus.Completed,
    });
    expect(items).toMatchObject([{ result: '{"id":"p-late"}' }]);
  });

  it("is kept although another instance took the held tree's lease since", async () => {
    const run = outboundFrame();
    const { key, lease } = await run.keyIn("execution-1");
    const answer = byHand<{ id: string }>();
    const ended = endOf(run, key, () =>
      run.idempotency.sendOnce(payment(key, () => answer.promise)),
    );
    await run.clock.advance(timeout);
    expect(await ended).toBeInstanceOf(CallOutcomeUnknownError);
    await heldAndTaken(run, lease);

    answer.resolve({ id: "p-late" });
    await vi.waitFor(() => {
      expect(run.reports.at(-1)?.outcome).toBe("sent");
    });

    const { items } = await run.store.findAllByTenantIdAndStatus({
      tenantId: "default",
      status: OutboundCallStatus.Completed,
    });
    expect(items).toMatchObject([{ result: '{"id":"p-late"}' }]);
    expect(run.logger.entries.map(({ code }) => code)).not.toContain(
      "outbound-call.answered-after-hand-over",
    );
  });
});

describe("#1843: whose abort ends the execution", () => {
  it("a frame opened with its own bound says what ends the whole", async () => {
    const branch = new AbortController();
    const whole = new AbortController().signal;
    const run = outboundFrame({ signal: branch.signal });
    const { key } = await run.keyIn("execution-1");
    const end = await run
      .inFrame(key, () => {
        const frame = currentFrame();
        if (frame === undefined) throw new Error("no frame");
        const other = { ...frame.execution, executionId: "another-tree" };
        // a branch has no open frame of its tree around it
        return runInFrame({ execution: other, step: frame.step, whole }, async () => {
          expect(currentFrame()?.whole).toBe(whole);
          await run.idempotency
            .sendOnce(
              payment(key, () => {
                branch.abort(new Error("a sibling failed"));
                return reset();
              }),
            )
            .catch(() => undefined);
          throw new Error("a sibling failed");
        });
      })
      .catch((error: unknown) => error);

    expect(end).toBeInstanceOf(CallOutcomeUnknownError);
  });
});

describe("#1843: which calls the framework may ask about by running their step again", () => {
  for (const [what, isUndo] of [
    ["an action's own call is one", false],
    ["an undo's call is none", true],
  ] as const)
    it(what, async () => {
      const run = outboundFrame();
      const { key } = await run.keyIn("execution-1");

      const end = await run
        .inFrame(key, () => {
          const frame = currentFrame();
          if (frame === undefined) throw new Error("no frame");
          const component = { ...frame.step.component, type: PrimaryPay };
          const step = { ...frame.step, component, ...(isUndo ? { compensates: frame.step } : {}) };
          return runInFrame({ ...frame, step }, () =>
            run.idempotency.sendOnce(payment(key, reset)),
          );
        })
        .catch((error: unknown) => error);

      const calls = end instanceof CallOutcomeUnknownError ? end.calls : [];
      expect(calls.map(({ isAskable }) => isAskable)).toEqual([isUndo ? undefined : true]);
    });
});
