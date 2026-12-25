/**
 * #508 AC1–AC3 — business idempotency keys: one charge per order (`order:<id>`) whatever tool call,
 * step, execution or thread makes it. The model calling the charge tool twice charges once; two
 * executions on two threads charge once; the same order with another amount is refused with
 * `IdempotencyError.KeyConflict` and nothing is charged — through the fenced effect, the tool and
 * `OutboundCalls`. An invalid key is refused before anything runs, and no error carries the key.
 */
import {
  IdempotencyError,
  OutboundCallError,
} from "../../src/core/error-families/effect-errors.js";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect } from "vitest";
import {
  ExecutionAuditEventKind,
  IdempotencyRunStatus,
  OutboundCallSendStatus,
  ToolCallStatus,
} from "../../src/index.js";
import {
  callTool,
  callTools,
  replyWith,
  TestConcurrency,
  testWith,
} from "../../src/testing/index.js";
import { seconds } from "../../src/units/index.js";
import { withInstancePiiKeys } from "../../src/testing/pii-parts.js";
import { TEST_PSEUDONYM_KEY } from "../../src/pii/application-key.js";
import { keyedDigestOf, tokenOf } from "../../src/pii/tokens.js";
import { BUSINESS_KEY_HANDLE_LABEL } from "../../src/infrastructure/fenced-effect-key.js";
import { ends, resetRecovery } from "../infrastructure/fixtures/recovery.workflow.js";
import { instance, settle } from "./fixtures/fence-takeover.js";
import { execute } from "../helpers/flow.js";
import {
  BusinessKeyApplication,
  CashierAgent,
  CashierStart,
  ChargeOrderStart,
  ChargeOrderTool,
  ledger,
  letLedgerGo,
  resetLedger,
  SendChargesStart,
  SendChargeStart,
  SendChargeTool,
} from "./fixtures/business-key.workflow.js";
import { gateway, LookupMode, resetGateway } from "./fixtures/payment-gateway.js";
import { untilReached } from "../helpers/reached.js";

const test = testWith(BusinessKeyApplication);
const real = testWith(BusinessKeyApplication, { concurrency: TestConcurrency.Real });
const two = testWith(BusinessKeyApplication, { instances: 2 });

beforeEach(() => {
  resetLedger();
  resetGateway();
  resetRecovery();
});

afterEach(() => {
  letLedgerGo();
});

/** Every message and serialized form along `error`'s cause chain. */
function chainTextOf(error: unknown): string {
  const parts: string[] = [];
  for (let at: unknown = error; at instanceof Error; at = at.cause)
    parts.push(at.message, JSON.stringify(at));
  return parts.join("\n");
}

/** Until `count` outbound charges are frozen before they are sent. */
async function frozenCharges(count: number): Promise<void> {
  await untilReached(() => ledger.frozen.length >= count, `${String(count)} charges never froze`);
}

describe("#508 AC1: the model calls the charge tool twice", () => {
  test("AC1: the model calls the charge tool twice for one order → charged once, second call Replayed", async ({
    app,
    mockModel,
  }) => {
    mockModel(CashierAgent).thenReturn(
      callTool(ChargeOrderTool, { orderId: "42", amountUsd: 10 }),
      callTool(ChargeOrderTool, { orderId: "42", amountUsd: 10 }),
      replyWith("Charged."),
    );

    const result = await execute(app, CashierStart, { text: "charge order 42, $10" });

    expect(ledger.charges).toEqual([{ orderId: "42", amountUsd: 10 }]);
    expect(ledger.effects).toEqual([IdempotencyRunStatus.Ran, IdempotencyRunStatus.Replayed]);
    expect(result.toolCalls.map((call) => call.output)).toEqual([
      { chargeId: "charge-42-1" },
      { chargeId: "charge-42-1" },
    ]);
  });

  test("AC3: the model charges the same order with another amount → the second call fails with the conflict, nothing more charged", async ({
    app,
    mockModel,
  }) => {
    mockModel(CashierAgent).thenReturn(
      callTool(ChargeOrderTool, { orderId: "42", amountUsd: 10 }),
      callTool(ChargeOrderTool, { orderId: "42", amountUsd: 12 }),
      replyWith("The second charge was refused."),
    );

    const result = await execute(app, CashierStart, { text: "charge order 42" });

    expect(ledger.charges).toEqual([{ orderId: "42", amountUsd: 10 }]);
    expect(result.toolCalls.map((call) => call.status)).toEqual([
      ToolCallStatus.Succeeded,
      ToolCallStatus.Failed,
    ]);
    expect(result.toolCalls[1]?.error).toMatchObject({
      code: "idempotency.key-conflict",
    });
    expect(JSON.stringify(result.toolCalls[1])).not.toContain("order:42");
  });
});

describe("#508 AC2: two executions on two threads", () => {
  test("AC2: two executions on two threads for one order → charged once (fenced effect), the second names the first", async ({
    app,
  }) => {
    const first = await execute(app, ChargeOrderStart, { orderId: "42", amountUsd: 10 });
    const second = await execute(app, ChargeOrderStart, { orderId: "42", amountUsd: 10 });

    expect(first.threadId).not.toBe(second.threadId);
    expect(ledger.charges).toHaveLength(1);
    expect(second.output).toEqual(first.output);
    expect(ledger.effects).toEqual([IdempotencyRunStatus.Ran, IdempotencyRunStatus.Replayed]);
    const rows = await app.auditLogOf({
      tenantId: "default",
      rootExecutionId: second.executionId,
    });
    expect(rows.filter((row) => row.kind === ExecutionAuditEventKind.IdempotencyRun)).toEqual([
      expect.objectContaining({
        replayedFrom: {
          executionId: first.executionId,
          nodeId: "charge-order-action",
          visitNumber: 1,
        },
      }),
    ]);
  });

  test("AC2: two executions on two threads for one order → charged once (outbound call), one provider call", async ({
    app,
  }) => {
    const first = await execute(app, SendChargeStart, { orderId: "42", amountUsd: 10 });
    const second = await execute(app, SendChargeStart, { orderId: "42", amountUsd: 10 });

    expect(gateway.calls).toHaveLength(1);
    expect(gateway.calls[0]?.idempotencyKey).toBe("kozeA6UXkFQOmJlRz1_iDumLcer6Ops_OXo1PjSvjAw");
    expect(second.output).toEqual(first.output);
    expect(ledger.outbound).toEqual([OutboundCallSendStatus.Sent, OutboundCallSendStatus.Replayed]);
    const calls = await app.outboundCallsOf({
      tenantId: "default",
      rootExecutionId: first.executionId,
    });
    // an operator's read shows the business key by its handle only (#508)
    expect(calls).toEqual([
      expect.objectContaining({
        businessKeyHash: TEST_KEYED,
        idempotencyKey: "kozeA6UXkFQOmJlRz1_iDumLcer6Ops_OXo1PjSvjAw",
      }),
    ]);
    expect(JSON.stringify(calls)).not.toContain("order:42");
    expect(JSON.stringify(calls)).not.toContain("order%3A42");
  });
});

describe("#508 AC3: the same order with another amount", () => {
  test("AC3: the same order with another amount → IdempotencyError.KeyConflict, nothing charged (fenced effect)", async ({
    app,
  }) => {
    await execute(app, ChargeOrderStart, { orderId: "42", amountUsd: 10 });

    await expect(
      execute(app, ChargeOrderStart, { orderId: "42", amountUsd: 12 }),
    ).rejects.toFailWith(IdempotencyError.KeyConflict, { effect: "charge" });
    expect(ledger.charges).toEqual([{ orderId: "42", amountUsd: 10 }]);
  });

  test("AC3: the same order with another amount → IdempotencyError.KeyConflict, nothing sent (outbound call)", async ({
    app,
  }) => {
    await execute(app, SendChargeStart, { orderId: "42", amountUsd: 10 });

    await expect(
      execute(app, SendChargeStart, { orderId: "42", amountUsd: 12 }),
    ).rejects.toFailWith(IdempotencyError.KeyConflict, { effect: "charge" });
    expect(gateway.calls).toHaveLength(1);
  });

  test("AC3: a concurrent call with another fingerprint under one business key is refused, not joined", async ({
    app,
  }) => {
    ledger.freeze = 1;
    const first = execute(app, SendChargeStart, { orderId: "42", amountUsd: 10 });
    await frozenCharges(1);

    const refused = execute(app, SendChargeStart, { orderId: "42", amountUsd: 12 });

    await expect(refused).rejects.toFailWith(IdempotencyError.KeyConflict, { effect: "charge" });
    letLedgerGo();
    await expect(first).resolves.toMatchObject({ output: { chargeId: "ch-42-1" } });
    expect(gateway.calls).toHaveLength(1);
  });

  test("AC3: the conflict's message and its serialized form carry no business key, only its hash", async ({
    app,
  }) => {
    await execute(app, ChargeOrderStart, { orderId: "42", amountUsd: 10 });

    const error = await execute(app, ChargeOrderStart, { orderId: "42", amountUsd: 12 }).catch(
      (thrown: unknown) => thrown,
    );

    expect(chainTextOf(error)).not.toContain("order:42");
    let conflict: unknown = error;
    while (conflict instanceof Error && !(conflict instanceof IdempotencyError.KeyConflict))
      conflict = conflict.cause;
    expect(conflict).toBeInstanceOf(IdempotencyError.KeyConflict);
    expect(conflict).toMatchObject({ businessKeyHash: expect.stringMatching(/^[0-9a-f]{12}$/u) });
  });
});

describe("#508: a pending call under a business key", () => {
  test("in flight in another execution of this instance: joined — the first charge, one provider call", async ({
    app,
  }) => {
    ledger.freeze = 1;
    const first = execute(app, SendChargeStart, { orderId: "42", amountUsd: 10 });
    await frozenCharges(1);

    const second = execute(app, SendChargeStart, { orderId: "42", amountUsd: 10 });
    await settle(); // the second execution reaches its call and joins the first
    letLedgerGo();

    expect((await second).output).toEqual((await first).output);
    expect(ledger.outbound).toEqual([OutboundCallSendStatus.Sent, OutboundCallSendStatus.Joined]);
    expect(gateway.calls).toHaveLength(1);
  });

  two(
    "in flight on another instance whose lease is alive: OutboundCallError.InFlight, nothing sent",
    async ({ apps }) => {
      const [a, b] = [instance(apps, 0), instance(apps, 1)];
      ledger.freeze = 1;
      const first = execute(a, SendChargeStart, { orderId: "42", amountUsd: 10 });
      await frozenCharges(1);

      await expect(
        execute(b, SendChargeStart, { orderId: "42", amountUsd: 10 }),
      ).rejects.toFailWith(OutboundCallError.InFlight, { call: "charge" });
      letLedgerGo();
      await first;
      expect(gateway.calls).toHaveLength(1);
    },
  );

  test("left pending by an execution whose lease is gone: the next execution reconciles it and sends it once", async ({
    app,
  }) => {
    ledger.freeze = 1;
    const first = execute(
      app,
      SendChargeStart,
      { orderId: "42", amountUsd: 10 },
      {
        threadId: "thread-first",
      },
    );
    first.catch(() => undefined);
    await frozenCharges(1);
    await app.cancel("thread-first", { tenantId: "default" });
    await first.catch(() => undefined);

    const second = await execute(app, SendChargeStart, { orderId: "42", amountUsd: 10 });

    expect(ledger.outbound).toEqual([OutboundCallSendStatus.Sent]);
    expect(gateway.lookups).toEqual([
      { idempotencyKey: "kozeA6UXkFQOmJlRz1_iDumLcer6Ops_OXo1PjSvjAw", attempt: 1 },
    ]);
    expect(gateway.calls).toEqual([
      { idempotencyKey: "kozeA6UXkFQOmJlRz1_iDumLcer6Ops_OXo1PjSvjAw", attempt: 2 },
    ]);
    expect(second.output).toEqual({ chargeId: "ch-42-1" });
  });
});

describe("#508: an invalid business key", () => {
  const INVALID = [
    ["too long", "x".repeat(200)],
    ["a control character", "4\n2"],
  ] as const;

  for (const [what, orderId] of INVALID)
    test(`${what}: IdempotencyError.InvalidKey before anything runs, the key not in the error`, async ({
      app,
    }) => {
      const error = await execute(app, ChargeOrderStart, { orderId, amountUsd: 10 }).catch(
        (thrown: unknown) => thrown,
      );

      expect(error).toBeInstanceOf(Error);
      await expect(Promise.reject(error as Error)).rejects.toFailWith(
        IdempotencyError.InvalidKey,
        {},
      );
      expect(chainTextOf(error)).not.toContain(`order:${orderId}`);
      expect(ledger.charges).toEqual([]);
    });
});

describe("#508: one owner per attempt — calls of one execution never race", () => {
  real(
    "AC1: two parallel tool calls in one execution charging one business key → one send, the other Joined",
    async ({ app, mockModel }) => {
      const charge = { orderId: "42", amountUsd: 10 };
      mockModel(CashierAgent).thenReturn(
        callTools(callTool(SendChargeTool, charge), callTool(SendChargeTool, charge)),
        replyWith("Charged once."),
      );

      const result = await execute(app, CashierStart, { text: "charge order 42 twice, quickly" });

      expect(gateway.calls).toHaveLength(1);
      expect([...ledger.outbound].sort()).toEqual([
        OutboundCallSendStatus.Joined,
        OutboundCallSendStatus.Sent,
      ]);
      expect(result.toolCalls.map((call) => call.output)).toEqual([
        { chargeId: "ch-42-1" },
        { chargeId: "ch-42-1" },
      ]);
    },
  );

  real(
    "two branches of one tree on one business key → one send, the other Joined",
    async ({ app }) => {
      const charge = { orderId: "42", amountUsd: 10 };

      const result = await execute(app, SendChargesStart, [charge, charge]);

      expect(gateway.calls).toHaveLength(1);
      expect([...ledger.outbound].sort()).toEqual([
        OutboundCallSendStatus.Joined,
        OutboundCallSendStatus.Sent,
      ]);
      expect(result.output).toEqual({ chargeIds: "ch-42-1, ch-42-1" });
    },
  );

  two(
    "a dead owner in the same execution, after a crash and its recovery → reconciled once, sent once",
    async ({ apps, clock, leases }) => {
      const [a, b] = [instance(apps, 0), instance(apps, 1)];
      await Promise.all([a.ready(), b.ready()]);
      ledger.freeze = 1;
      const dying = execute(a, SendChargeStart, { orderId: "42", amountUsd: 10 });
      dying.catch(() => undefined);
      await frozenCharges(1);
      // A recorded the intent and froze before sending; B's sweep takes the tree over
      leases.freeze(a);
      await clock.advance(seconds(31));
      await clock.advance(seconds(31));
      const [end] = await ends(1);

      expect(gateway.lookups).toEqual([
        { idempotencyKey: "kozeA6UXkFQOmJlRz1_iDumLcer6Ops_OXo1PjSvjAw", attempt: 1 },
      ]);
      expect(gateway.calls).toEqual([
        { idempotencyKey: "kozeA6UXkFQOmJlRz1_iDumLcer6Ops_OXo1PjSvjAw", attempt: 2 },
      ]);
      expect(end?.output).toEqual({ chargeId: "ch-42-1" });
      leases.thaw(a);
    },
  );
});

describe("#508: a business key never leaves in an error", () => {
  test("an unreconciled call under a business key names its key by hash only", async ({ app }) => {
    ledger.freeze = 1;
    const first = execute(
      app,
      SendChargeStart,
      { orderId: "42", amountUsd: 10 },
      {
        threadId: "thread-first",
      },
    );
    first.catch(() => undefined);
    await frozenCharges(1);
    await app.cancel("thread-first", { tenantId: "default" });
    await first.catch(() => undefined);
    gateway.lookup = LookupMode.Unknown;

    // nobody knows what became of it (#1843): the execution is held, the call named by its hash
    const output = await execute(app, SendChargeStart, { orderId: "42", amountUsd: 10 });

    const { items } = await app.listHeld({ tenantId: "default" });
    expect(output).toMatchObject({ isHeld: true, holdReason: "effect-outcome-unknown" });
    expect(items.flatMap((held) => held.unknownEffects ?? [])).toMatchObject([
      { callId: "kozeA6UXkFQOmJlRz1_iDumLcer6Ops_OXo1PjSvjAw" },
    ]);
    expect(JSON.stringify([output, items])).not.toContain("order:42");
    expect(gateway.calls).toEqual([]);
  });
});

describe("#508: two instances racing on one business key", () => {
  two(
    "two executions on two instances racing on the business-key intent a failed send left → exactly one send",
    async ({ apps }) => {
      const [a, b] = [instance(apps, 0), instance(apps, 1)];
      gateway.failNext = 1;
      // the gateway's error is no proof that nothing was charged (#1843): held, its intent open
      expect(await execute(a, SendChargeStart, { orderId: "42", amountUsd: 10 })).toMatchObject({
        isHeld: true,
      });

      const outcomes = await Promise.allSettled([
        execute(a, SendChargeStart, { orderId: "42", amountUsd: 10 }),
        execute(b, SendChargeStart, { orderId: "42", amountUsd: 10 }),
      ]);

      expect(gateway.calls.map((call) => call.attempt)).toEqual([1, 2]);
      expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).not.toHaveLength(0);
      expect(ledger.outbound.filter((status) => status === OutboundCallSendStatus.Sent)).toEqual([
        OutboundCallSendStatus.Sent,
      ]);
    },
  );
});

/** The conflict at the end of `error`'s cause chain. */
function conflictOf(error: unknown): IdempotencyError.KeyConflict {
  for (let at: unknown = error; at instanceof Error; at = at.cause)
    if (at instanceof IdempotencyError.KeyConflict) return at;
  throw new Error("no IdempotencyError.KeyConflict in the chain");
}

/** The conflict of charging order 42 for $10, then $12, on `app`. */
async function conflictOn(
  app: Parameters<typeof execute>[0],
): Promise<IdempotencyError.KeyConflict> {
  await execute(app, ChargeOrderStart, { orderId: "42", amountUsd: 10 });
  const error = await execute(app, ChargeOrderStart, { orderId: "42", amountUsd: 12 }).catch(
    (thrown: unknown) => thrown,
  );
  return conflictOf(error);
}

const UNKEYED = createHash("sha256").update("order:42").digest("hex");
/** order:42's handle under the test's fixed PII key: under its own subkey, its input prefixed. */
const HANDLE_KEY = keyedDigestOf(TEST_PSEUDONYM_KEY, BUSINESS_KEY_HANDLE_LABEL);
const TEST_KEYED = keyedDigestOf(HANDLE_KEY, "business-key\u0000order:42").slice(0, 12);

describe("#508: a business key's handle is keyed", () => {
  const perExecution = testWith(BusinessKeyApplication, withInstancePiiKeys({}));

  test("the same business key gives the same handle within one application", async ({ app }) => {
    const first = await conflictOn(app);
    const again = conflictOf(
      await execute(app, ChargeOrderStart, { orderId: "42", amountUsd: 14 }).catch(
        (thrown: unknown) => thrown,
      ),
    );

    expect(first.businessKeyHash).toBe(TEST_KEYED);
    expect(again.businessKeyHash).toBe(first.businessKeyHash);
  });

  test("the message has neither the raw key nor its unkeyed SHA-256", async ({ app }) => {
    const conflict = await conflictOn(app);

    const text = `${conflict.message}\n${JSON.stringify(conflict)}`;
    expect(text).not.toContain("order:42");
    expect(text).not.toContain(UNKEYED.slice(0, 12));
    expect(conflict.businessKeyHash).not.toBe(UNKEYED.slice(0, 12));
  });

  test("the handle of a value never equals the PII token of that value under the same key", async ({
    app,
  }) => {
    const conflict = await conflictOn(app);
    const token = tokenOf("text", "order:42", TEST_PSEUDONYM_KEY, {});
    const plainHmac = keyedDigestOf(TEST_PSEUDONYM_KEY, "order:42");

    expect(conflict.businessKeyHash).toBe(TEST_KEYED);
    expect(token).not.toContain(String(conflict.businessKeyHash));
    expect(plainHmac.startsWith(String(conflict.businessKeyHash))).toBe(false);
  });

  perExecution(
    "another PII key gives another handle: each execution's own key (#334) against the test's",
    async ({ app }) => {
      const conflict = await conflictOn(app);
      const another = conflictOf(
        await execute(app, ChargeOrderStart, { orderId: "42", amountUsd: 14 }).catch(
          (thrown: unknown) => thrown,
        ),
      );

      expect(conflict.businessKeyHash).toMatch(/^[0-9a-f]{12}$/u);
      expect(conflict.businessKeyHash).not.toBe(TEST_KEYED);
      expect(another.businessKeyHash).not.toBe(conflict.businessKeyHash);
    },
  );
});
