/**
 * #1843 / #1850 (unwind-calls shard): unit tests for `calls-left.ts` and `calls-told.ts`.
 */
import { describe, expect, it, vi } from "vitest";
import { toldCallsLeft } from "../../../src/app/compensation/calls-left.js";
import { withCallsTold } from "../../../src/app/compensation/calls-told.js";
import type { EffectUnderWay } from "../../../src/app/remote/effects-under-way.js";
import type { OutboundCallRecord } from "../../../src/infrastructure/outbound-call-record.js";
import { OutboundCallStatus } from "../../../src/infrastructure/outbound-call-status.js";

const TREE = { tenantId: "acme", rootExecutionId: "root-1" };

function callOf(overrides: Partial<OutboundCallRecord> = {}): OutboundCallRecord {
  return {
    tenantId: "acme",
    rootExecutionId: "root-1",
    executionId: "root-1",
    workflow: "desk",
    target: "payments",
    operation: "charge",
    name: "charge-card",
    idempotencyKey: "k-1",
    request: "{}",
    attempt: 1,
    attemptOwner: "owner-1",
    step: { nodeId: "charge", visitNumber: 1 },
    status: OutboundCallStatus.Pending,
    token: 1,
    leaseExecutionId: "root-1",
    recordedAt: new Date(0).toISOString(),
    ...overrides,
  };
}

function logOf() {
  return { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() };
}

describe("toldCallsLeft (#1843)", () => {
  it("warns with subject and does not throw when reading outbound calls fails", async () => {
    const log = logOf();
    const recordCallLeft = vi.fn();
    const compensation = {
      outboundCalls: {
        findAllByTenantIdAndRootExecutionId: vi.fn().mockRejectedValue(new Error("db down")),
      },
    };

    await expect(
      toldCallsLeft({ compensation, log } as never, TREE, { recordCallLeft }),
    ).resolves.toBeUndefined();

    expect(recordCallLeft).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledOnce();
    expect(log.warn).toHaveBeenCalledWith(
      "execution.unknown-calls-unread",
      expect.stringContaining("root-1"),
      { executionId: "root-1", tenantId: "acme" },
    );
    expect(log.warn.mock.calls[0]?.[1]).toContain("db down");
  });

  it("records nothing and logs nothing when compensation or outboundCalls is absent", async () => {
    const log = logOf();
    const recordCallLeft = vi.fn();

    await toldCallsLeft({ compensation: undefined, log }, TREE, { recordCallLeft });
    await toldCallsLeft({ compensation: {}, log } as never, TREE, { recordCallLeft });

    expect(recordCallLeft).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("ignores non-pending calls and logs nothing when none are pending", async () => {
    const log = logOf();
    const recordCallLeft = vi.fn();
    const compensation = {
      outboundCalls: {
        findAllByTenantIdAndRootExecutionId: vi
          .fn()
          .mockResolvedValue([
            callOf({ status: OutboundCallStatus.Completed }),
            callOf({ idempotencyKey: "k-2", status: OutboundCallStatus.Failed }),
          ]),
      },
    };

    await toldCallsLeft({ compensation, log } as never, TREE, { recordCallLeft });

    expect(recordCallLeft).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("records each pending call and joins multiple names with comma-space", async () => {
    const log = logOf();
    const recordCallLeft = vi.fn();
    const pendingA = callOf({ idempotencyKey: "k-a", name: "charge" });
    const pendingB = callOf({ idempotencyKey: "k-b", name: "reserve" });
    const done = callOf({ idempotencyKey: "k-done", status: OutboundCallStatus.Completed });
    const compensation = {
      outboundCalls: {
        findAllByTenantIdAndRootExecutionId: vi.fn().mockResolvedValue([pendingA, done, pendingB]),
      },
    };

    await toldCallsLeft({ compensation, log } as never, TREE, { recordCallLeft });

    expect(recordCallLeft).toHaveBeenCalledTimes(2);
    expect(recordCallLeft).toHaveBeenNthCalledWith(1, pendingA);
    expect(recordCallLeft).toHaveBeenNthCalledWith(2, pendingB);
    expect(log.warn).toHaveBeenCalledOnce();
    const [kind, text, subject] = log.warn.mock.calls[0] as [string, string, unknown];
    expect(kind).toBe("execution.cancelled-with-unknown-calls");
    expect(subject).toEqual({ executionId: "root-1", tenantId: "acme" });
    expect(text).toContain(
      "charge to payments by charge (k-a), reserve to payments by charge (k-b)",
    );
  });

  it("tolerates a lease without recordCallLeft while still warning", async () => {
    const log = logOf();
    const compensation = {
      outboundCalls: {
        findAllByTenantIdAndRootExecutionId: vi.fn().mockResolvedValue([callOf()]),
      },
    };

    await expect(toldCallsLeft({ compensation, log } as never, TREE, {})).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalledOnce();
  });
});

describe("withCallsTold (#1850)", () => {
  const lostA: EffectUnderWay = {
    effect: { name: "charge", executionId: "exec-1", step: "charge:1" },
  } as EffectUnderWay;
  const lostB: EffectUnderWay = {
    effect: { name: "ship", executionId: "exec-1", step: "ship:1" },
  } as EffectUnderWay;

  it("returns input without querying when outboundCalls is absent or underWay is empty", async () => {
    const find = vi.fn().mockResolvedValue([callOf()]);

    expect(await withCallsTold({}, TREE, [lostA])).toEqual([lostA]);
    expect(
      await withCallsTold(
        { outboundCalls: { findAllByTenantIdAndRootExecutionId: find } },
        TREE,
        [],
      ),
    ).toEqual([]);
    expect(find).not.toHaveBeenCalled();
  });

  it("marks only the steps matching executionId, nodeId, and visitNumber", async () => {
    const find = vi
      .fn()
      .mockResolvedValue([
        callOf({ executionId: "exec-1", step: { nodeId: "charge", visitNumber: 1 } }),
        callOf({ executionId: "exec-2", step: { nodeId: "ship", visitNumber: 1 } }),
        callOf({ executionId: "exec-1", step: { nodeId: "ship", visitNumber: 2 } }),
      ]);

    const result = await withCallsTold(
      { outboundCalls: { findAllByTenantIdAndRootExecutionId: find } },
      TREE,
      [lostA, lostB],
    );

    expect(result).toEqual([{ ...lostA, hasCalled: true }, lostB]);
  });

  it("leaves all steps unmarked when reading outbound calls rejects", async () => {
    const find = vi.fn().mockRejectedValue(new Error("store offline"));
    const lostNoExec: EffectUnderWay = {
      effect: { name: "audit" },
    } as EffectUnderWay;

    const result = await withCallsTold(
      { outboundCalls: { findAllByTenantIdAndRootExecutionId: find } },
      TREE,
      [lostA, lostB, lostNoExec],
    );

    expect(result).toEqual([lostA, lostB, lostNoExec]);
  });
});
