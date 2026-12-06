/**
 * #1459 (ADR-0041, mutation shards `keys-and-calls`, `fenced-reach`): `Idempotency.fenced` — its option,
 * signal and lease checks (before and after `fn`, and in an unleased frame), its refusal outside an
 * application, nested effect-scope refusals across `fenced`, `runOnce` and `sendOnce`, and the named
 * effect scopes opened for `runOnce`, `fenced`, `send`, `isDefiniteFailure` and `reconcile`.
 */
import { describe, expect, it } from "vitest";
import { guardCall, inComponent } from "../../src/app/effect-guard.js";
import { IDEMPOTENCY_OUTSIDE_APPLICATION } from "../../src/app/idempotency.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { IdempotencyError } from "../../src/core/error-families/effect-errors.js";
import { OutboundCallError } from "../../src/core/error-families/outbound-call-errors.js";
import { ExecutionContextUnavailableError } from "../../src/flow/context/errors.js";
import { runInFrame, type FrameLease } from "../../src/flow/context/frame.js";
import { OutboundRecovery, Reconciliation } from "../../src/index.js";
import { hours, seconds } from "../../src/units/index.js";
import { testFrame } from "../helpers/frame.js";
import { outboundFrame, rejectionOf } from "../helpers/outbound-frame.js";

const NOTHING = "— nothing was recorded, run or sent";

function callFenced(idempotency: object, name: unknown, fn: unknown): Promise<unknown> {
  const method = Reflect.get(idempotency, "fenced") as (...args: unknown[]) => Promise<unknown>;
  return Reflect.apply(method, idempotency, [name, fn]);
}

describe("#1459: Idempotency.fenced option, context and lease checks", () => {
  it("outside an application's container fenced is refused with its own message", async () => {
    const error = await rejectionOf(IDEMPOTENCY_OUTSIDE_APPLICATION.fenced());

    expect(error).toEqual(
      new TypeError(
        "Idempotency.fenced: a fenced write runs in an application (createApp, testWith, a unit runner) — its lease is the application's infrastructure",
      ),
    );
  });

  it.each([undefined, null, "put it", 42])(
    "refuses a callback %s that is not a function before checking any execution",
    async (bad) => {
      const { idempotency } = outboundFrame();
      const error = await rejectionOf(callFenced(idempotency, "put", bad));

      expect(error).toBeInstanceOf(ConfigError.Option);
      expect((error as Error).message).toBe(`Idempotency.fenced: fn is not a function ${NOTHING}`);
    },
  );

  it("refuses outside an execution naming Idempotency as the consumer", async () => {
    const { idempotency } = outboundFrame();
    const error = await rejectionOf(idempotency.fenced("put", () => "done"));

    expect(error).toBeInstanceOf(ExecutionContextUnavailableError);
    expect((error as Error).message).toMatch(
      /^Idempotency read executionContext\.signal outside an execution\./u,
    );
  });

  it("throws the step signal's abort reason before renewing the lease or running fn", async () => {
    const reason = new Error("step aborted");
    const frame = outboundFrame({ signal: AbortSignal.abort(reason) });
    const { key } = await frame.keyIn("execution-1");
    let ran = false;

    const error = await rejectionOf(
      frame.inFrame(key, () =>
        frame.idempotency.fenced("put", () => {
          ran = true;
          return "done";
        }),
      ),
    );

    expect(error).toBe(reason);
    expect(ran).toBe(false);
  });

  it("runs in an unleased frame (such as a standalone tool call) when no lease is present", async () => {
    const { idempotency } = outboundFrame();

    const syncResult = await runInFrame(testFrame(), () => idempotency.fenced("put", () => "ok"));
    const asyncResult = await runInFrame(testFrame(), () =>
      idempotency.fenced("put", () => Promise.resolve("async-ok")),
    );

    expect(syncResult).toBe("ok");
    expect(asyncResult).toBe("async-ok");
  });

  it("renews the lease first, asserts it held before and after fn, and rejects if any check fails", async () => {
    const { idempotency } = outboundFrame();
    const base = testFrame();
    const runWithLease = <T>(lease: Partial<FrameLease>, fn: () => Promise<T> | T): Promise<T> => {
      const fullLease: FrameLease = {
        tenantId: "default",
        leaseExecutionId: "execution-1",
        scopeKey: "default:execution-1",
        token: 1,
        trustedUntil: Number.POSITIVE_INFINITY,
        isYielded: false,
        assertHeld: () => undefined,
        renewNow: () => Promise.resolve(),
        enterStep: () => Promise.resolve(() => undefined),
        ...lease,
      };
      return runInFrame({ ...base, execution: { ...base.execution, lease: fullLease } }, () =>
        idempotency.fenced("put", fn),
      );
    };

    const order: string[] = [];
    let checks = 0;
    const value = await runWithLease(
      {
        renewNow: async () => {
          await Promise.resolve();
          order.push("renewNow");
        },
        assertHeld: () => {
          checks += 1;
          order.push(`assertHeld:${String(checks)}`);
        },
      },
      async () => {
        order.push("fn:start");
        await Promise.resolve();
        order.push("fn:end");
        return "written";
      },
    );
    expect(value).toBe("written");
    expect(order).toEqual(["renewNow", "assertHeld:1", "fn:start", "fn:end", "assertHeld:2"]);

    let ranOnRenewFailure = false;
    await expect(
      runWithLease({ renewNow: () => Promise.reject(new Error("renew failed")) }, () => {
        ranOnRenewFailure = true;
        return "never";
      }),
    ).rejects.toThrow("renew failed");
    expect(ranOnRenewFailure).toBe(false);

    let ranOnBeforeFailure = false;
    await expect(
      runWithLease(
        {
          assertHeld: () => {
            throw new Error("lost before fn");
          },
        },
        () => {
          ranOnBeforeFailure = true;
          return "never";
        },
      ),
    ).rejects.toThrow("lost before fn");
    expect(ranOnBeforeFailure).toBe(false);

    let afterCalls = 0;
    await expect(
      runWithLease(
        {
          assertHeld: () => {
            afterCalls += 1;
            if (afterCalls === 2) throw new Error("lost during fn");
          },
        },
        () => "done",
      ),
    ).rejects.toThrow("lost during fn");
  });
});

describe("#1459: nested Idempotency calls and named callback effect scopes", () => {
  it.each([
    [
      "fenced",
      (frame: ReturnType<typeof outboundFrame>) => frame.idempotency.fenced("inner", () => 1),
      'Idempotency.fenced "inner"',
    ],
    [
      "runOnce",
      (frame: ReturnType<typeof outboundFrame>) =>
        frame.idempotency.runOnce({ name: "charge", ttl: hours(1), execute: () => 1 }),
      'Idempotency.runOnce "charge"',
    ],
    [
      "sendOnce",
      (frame: ReturnType<typeof outboundFrame>) =>
        frame.idempotency.sendOnce({
          name: "pay",
          target: "gateway",
          request: {},
          timeout: seconds(5),
          ttl: hours(1),
          send: () => Promise.resolve(1),
          recovery: OutboundRecovery.replayWithin(hours(1)),
        }),
      'Idempotency.sendOnce "pay"',
    ],
  ] as const)(
    "refuses %s inside an open fenced callback, naming both",
    async (_kind, call, who) => {
      const frame = outboundFrame();
      const { key } = await frame.keyIn("execution-1");

      const error = await rejectionOf(
        frame.inFrame(key, () => frame.idempotency.fenced("outer", () => call(frame))),
      );

      expect(error).toBeInstanceOf(IdempotencyError.NestedEffect);
      expect((error as Error).message).toBe(
        `${who} was called inside Idempotency.fenced "outer": an effect is one callback at a time — nothing ran`,
      );
    },
  );

  it("opens the named run-once and fenced effect scopes for their callbacks", async () => {
    const frame = outboundFrame();
    const { key } = await frame.keyIn("execution-1");

    const runError = await rejectionOf(
      frame.inFrame(key, () =>
        inComponent("step-action", "idempotent", () =>
          frame.idempotency.runOnce({
            name: "charge-step",
            ttl: hours(1),
            execute: () => {
              guardCall({ service: "Db", effect: "writes-db" });
              guardCall({ service: "Mail", effect: "writes-external" });
              return 1;
            },
          }),
        ),
      ),
    );
    expect(runError).toBeInstanceOf(IdempotencyError.UnprotectedWrite);
    expect(runError).toMatchObject({ scope: "run-once" });
    expect((runError as Error).message).toContain('the execute of runOnce "charge-step"');

    const fencedError = await rejectionOf(
      frame.inFrame(key, () =>
        inComponent("step-action", "idempotent", () =>
          frame.idempotency.fenced("put-step", () => {
            guardCall({ service: "Upsert", effect: "writes-idempotent" });
            guardCall({ service: "Db", effect: "writes-db" });
            return 1;
          }),
        ),
      ),
    );
    expect(fencedError).toBeInstanceOf(IdempotencyError.UnprotectedWrite);
    expect(fencedError).toMatchObject({ scope: "fenced" });
    expect((fencedError as Error).message).toContain('Idempotency.fenced "put-step"');
  });

  it("opens the named send, isDefiniteFailure and reconcile effect scopes in sendOnce", async () => {
    const frame = outboundFrame();
    const { key: sendKey } = await frame.keyIn("execution-1", "order:1");

    const sendError = await rejectionOf(
      inComponent("step-action", "idempotent", () =>
        frame.send(sendKey, {
          target: "gateway",
          request: { amount: 1 },
          send: () => {
            guardCall({ service: "Gateway", effect: "writes-external" });
            guardCall({ service: "Db", effect: "writes-db" });
            return Promise.resolve({ ok: true });
          },
          recovery: OutboundRecovery.replayWithin(hours(1)),
        }),
      ),
    );
    expect(sendError).toBeInstanceOf(IdempotencyError.UnprotectedWrite);
    expect(sendError).toMatchObject({ scope: "send" });
    expect((sendError as Error).message).toContain(`the send of sendOnce "${sendKey.name}"`);

    const { key: failKey } = await frame.keyIn("execution-2", "order:2");
    let classifierError: unknown;
    const sendOutcomeError = await rejectionOf(
      frame.send(failKey, {
        target: "gateway",
        request: { amount: 1 },
        send: () => Promise.reject(new Error("declined")),
        isDefiniteFailure: () => {
          guardCall({ service: "Pure", effect: "pure" });
          try {
            guardCall({ service: "Reader", effect: "reads" });
          } catch (error) {
            classifierError = error;
            throw error;
          }
          return true;
        },
        recovery: OutboundRecovery.replayWithin(hours(1)),
      }),
    );
    expect(sendOutcomeError).toMatchObject({ message: "declined" });
    expect(classifierError).toBeInstanceOf(IdempotencyError.UnprotectedWrite);
    expect(classifierError).toMatchObject({ scope: "is-definite-failure" });
    expect((classifierError as Error).message).toContain(
      `the isDefiniteFailure of sendOnce "${failKey.name}"`,
    );

    const reconcileError = await rejectionOf(
      frame.send(failKey, {
        target: "gateway",
        request: { amount: 1 },
        send: () => Promise.resolve({ ok: true }),
        recovery: OutboundRecovery.permanentLookup(() => {
          guardCall({ service: "Reader", effect: "reads" });
          guardCall({ service: "Db", effect: "writes-db" });
          return Reconciliation.notExecuted();
        }),
      }),
    );
    expect(reconcileError).toBeInstanceOf(OutboundCallError.Unreconciled);
    const reconcileCause = (reconcileError as Error).cause;
    expect(reconcileCause).toBeInstanceOf(IdempotencyError.UnprotectedWrite);
    expect(reconcileCause).toMatchObject({ scope: "reconcile" });
    expect((reconcileCause as Error).message).toContain(
      `the reconcile of sendOnce "${failKey.name}"`,
    );
  });
});
