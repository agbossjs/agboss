/**
 * Unit tests for `src/app/settle-price-booking.ts` (#1843): booking a settled or completed
 * outbound call's declared price once, skipping refused A2A calls, invalid/zero costs, missing
 * timestamps, and unreadable rows, and logging + rethrowing on ledger failure.
 */
import { describe, expect, it, vi } from "vitest";
import {
  bookCallPriceOnce,
  bookCompletedTreePrices,
  bookDepsTreePrices,
  bookSettledCallPrice,
  isUnchargedStoredCall,
} from "../../src/app/settle-price-booking.js";
import { BudgetScope } from "../../src/budgets/budget.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import type { CostCounter } from "../../src/infrastructure/cost-ledger.repository.js";
import type { ExecutionTree } from "../../src/infrastructure/execution-tree.repository.js";
import type { FrameworkLog } from "../../src/infrastructure/logger.js";
import {
  OutboundCallStatus,
  type OutboundCallRecord,
} from "../../src/infrastructure/outbound-call.repository.js";
import { usd } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";

const COUNTER: CostCounter = {
  budget: "tenant-daily",
  scope: BudgetScope.Tenant,
  key: "default",
  period: "2026-12-25",
};

const TREE: ExecutionTree = { tenantId: "default", rootExecutionId: "root-1" };

const makeLog = () => {
  const errors: { code: string; message: string; subject: unknown }[] = [];
  const warnings: typeof errors = [];
  const log: FrameworkLog = {
    debug: () => undefined,
    info: () => undefined,
    warn: (code, message, subject) => {
      warnings.push({ code, message, subject });
    },
    error: (code, message, subject) => {
      errors.push({ code, message, subject });
    },
  };
  return { log, errors, warnings };
};

const BASE_COST = {
  usd: 1.5,
  ledgerId: "outbound:k-1:price",
  service: "outbound:bank",
  counters: [COUNTER],
};

const pricedCall = (overrides: Partial<OutboundCallRecord> = {}): OutboundCallRecord =>
  asFixture<OutboundCallRecord>({
    name: "charge",
    operation: "transfer",
    target: "bank",
    idempotencyKey: "k-1",
    executionId: "exec-1",
    tenantId: "default",
    status: OutboundCallStatus.Completed,
    endedAt: "2026-12-25T10:00:00.000Z",
    result: '{"ok":true}',
    cost: BASE_COST,
    ...overrides,
  });

describe("isUnchargedStoredCall", () => {
  it("returns true only for a2a: calls whose JSON result has refused: true", () => {
    const a2a = (result?: string) =>
      pricedCall({
        ...(result === undefined ? { result: undefined } : { result }),
        cost: { usd: 1, ledgerId: "a2a:m-1:price", service: "a2a:peer", counters: [COUNTER] },
      });

    expect(isUnchargedStoredCall(pricedCall({ cost: undefined }))).toBe(false);
    expect(isUnchargedStoredCall(pricedCall({ result: '{"refused":true}' }))).toBe(false);
    // endsWith("a2a:") must not match
    expect(
      isUnchargedStoredCall(
        pricedCall({
          result: '{"refused":true}',
          cost: { usd: 1, ledgerId: "x:a2a:", service: "a2a:peer", counters: [COUNTER] },
        }),
      ),
    ).toBe(false);
    expect(isUnchargedStoredCall(a2a(undefined))).toBe(false);
    expect(isUnchargedStoredCall(a2a("{bad json"))).toBe(false);
    expect(isUnchargedStoredCall(a2a("null"))).toBe(false);
    expect(isUnchargedStoredCall(a2a("true"))).toBe(false);
    expect(isUnchargedStoredCall(a2a('{"refused":false}'))).toBe(false);
    expect(isUnchargedStoredCall(a2a('{"refused":"yes"}'))).toBe(false);
    expect(isUnchargedStoredCall(a2a('{"ok":true}'))).toBe(false);
    expect(isUnchargedStoredCall(a2a('{"refused":true}'))).toBe(true);
  });
});

describe("bookCallPriceOnce", () => {
  it("an entry older than the ledger keeps is final: a warning, false, and the tree's other calls are booked", async () => {
    const { log, errors, warnings } = makeLog();
    const expired = new StoreError.LedgerEntryExpired({
      ledgerIds: [BASE_COST.ledgerId],
      prunedBefore: new Date("2026-12-27T00:00:00.000Z"),
    });
    const saveAll = vi.fn().mockRejectedValue(expired);

    expect(await bookCallPriceOnce({ costLedger: { saveAll }, log }, pricedCall())).toBe(false);

    expect(errors).toEqual([]);
    expect(warnings).toEqual([
      {
        code: "cost-ledger.booking-expired",
        message:
          'outbound call "charge" (transfer on bank, key k-1) ended before the entries the ledger keeps: its declared price is not booked again — if it never was, the budgets do not show it',
        subject: { executionId: "exec-1", tenantId: "default" },
      },
    ]);

    saveAll.mockReset().mockRejectedValueOnce(expired).mockResolvedValue(undefined);
    const later = pricedCall({ cost: { ...BASE_COST, ledgerId: "outbound:k-2:price" } });
    const outboundCalls = {
      findAllByTenantIdAndRootExecutionId: () => Promise.resolve([pricedCall(), later]),
    };
    await bookCompletedTreePrices({ costLedger: { saveAll }, outboundCalls, log }, TREE);
    expect(saveAll).toHaveBeenCalledTimes(2);
    expect(saveAll).toHaveBeenLastCalledWith(
      [COUNTER],
      [expect.objectContaining({ ledgerId: "outbound:k-2:price" })],
    );
  });

  it("returns false without a ledger, cost, finite positive usd, counters, timestamp, or when uncharged", async () => {
    const { log } = makeLog();
    const saveAll = vi.fn().mockResolvedValue(undefined);
    const surface = { costLedger: { saveAll }, log };

    expect(await bookCallPriceOnce({ log }, pricedCall())).toBe(false);
    expect(await bookCallPriceOnce(surface, pricedCall({ cost: undefined }))).toBe(false);
    expect(
      await bookCallPriceOnce(surface, pricedCall({ cost: { ...BASE_COST, usd: Number.NaN } })),
    ).toBe(false);
    expect(await bookCallPriceOnce(surface, pricedCall({ cost: { ...BASE_COST, usd: 0 } }))).toBe(
      false,
    );
    expect(await bookCallPriceOnce(surface, pricedCall({ cost: { ...BASE_COST, usd: -1 } }))).toBe(
      false,
    );
    expect(
      await bookCallPriceOnce(surface, pricedCall({ cost: { ...BASE_COST, counters: [] } })),
    ).toBe(false);
    expect(
      await bookCallPriceOnce(
        surface,
        pricedCall({
          result: '{"refused":true}',
          cost: { usd: 1, ledgerId: "a2a:m-1:price", service: "a2a:peer", counters: [COUNTER] },
        }),
      ),
    ).toBe(false);
    expect(await bookCallPriceOnce(surface, pricedCall({ endedAt: undefined }))).toBe(false);
    expect(await bookCallPriceOnce(surface, pricedCall({ endedAt: "not-a-date" }))).toBe(false);
    expect(saveAll).not.toHaveBeenCalled();
  });

  it("uses endedAt, then settlement.settledAt, then fallbackAt, and returns true on save", async () => {
    const { log } = makeLog();
    const saveAll = vi.fn().mockResolvedValue(undefined);
    const surface = { costLedger: { saveAll }, log };

    expect(await bookCallPriceOnce(surface, pricedCall(), "2026-01-01T00:00:00.000Z")).toBe(true);
    expect(saveAll).toHaveBeenLastCalledWith(
      [COUNTER],
      [
        expect.objectContaining({
          model: "outbound:bank",
          caller: "service:outbound:bank",
          costUsd: usd(1.5),
          ledgerId: "outbound:k-1:price",
          madeAt: new Date("2026-12-25T10:00:00.000Z"),
        }),
      ],
    );

    expect(
      await bookCallPriceOnce(
        surface,
        pricedCall({
          endedAt: undefined,
          settlement: { outcome: "executed", settledAt: "2026-12-25T11:00:00.000Z" },
        }),
        "2026-01-01T00:00:00.000Z",
      ),
    ).toBe(true);
    expect(saveAll).toHaveBeenLastCalledWith(
      [COUNTER],
      [expect.objectContaining({ madeAt: new Date("2026-12-25T11:00:00.000Z") })],
    );

    expect(
      await bookCallPriceOnce(
        surface,
        pricedCall({ endedAt: undefined }),
        "2026-12-25T12:00:00.000Z",
      ),
    ).toBe(true);
    expect(saveAll).toHaveBeenLastCalledWith(
      [COUNTER],
      [expect.objectContaining({ madeAt: new Date("2026-12-25T12:00:00.000Z") })],
    );
  });

  it("logs booking-failed with call facts and rethrows ledger errors", async () => {
    const { log, errors } = makeLog();
    const failure = new ExecutionError.Fenced({
      scopeKey: "default:exec-1",
      token: 1,
      observedToken: 2,
      tenantId: "default",
      leaseExecutionId: "exec-1",
    });
    const saveAll = vi.fn().mockRejectedValue(failure);

    await expect(bookCallPriceOnce({ costLedger: { saveAll }, log }, pricedCall())).rejects.toBe(
      failure,
    );
    expect(errors).toEqual([
      {
        code: "cost-ledger.booking-failed",
        message:
          'outbound call "charge" (transfer on bank, key k-1) was executed, but its declared price could not be booked (execution.lease-lost.fenced)',
        subject: { executionId: "exec-1", tenantId: "default" },
      },
    ]);
  });
});

describe("bookSettledCallPrice", () => {
  it("books only when outcome is executed", async () => {
    const { log } = makeLog();
    const saveAll = vi.fn().mockResolvedValue(undefined);
    const surface = { costLedger: { saveAll }, log };

    await bookSettledCallPrice(surface, pricedCall(), "not-executed", "2026-12-25T10:00:00.000Z");
    expect(saveAll).not.toHaveBeenCalled();

    await bookSettledCallPrice(
      surface,
      pricedCall({ endedAt: undefined }),
      "executed",
      "2026-12-25T10:00:00.000Z",
    );
    expect(saveAll).toHaveBeenCalledTimes(1);
    expect(saveAll).toHaveBeenLastCalledWith(
      [COUNTER],
      [expect.objectContaining({ madeAt: new Date("2026-12-25T10:00:00.000Z") })],
    );
  });
});

describe("bookCompletedTreePrices and bookDepsTreePrices", () => {
  it("returns early without ledger or outboundCalls store", async () => {
    const { log } = makeLog();
    const findAllByTenantIdAndRootExecutionId = vi.fn().mockResolvedValue([]);
    const saveAll = vi.fn().mockResolvedValue(undefined);

    await bookCompletedTreePrices(
      { outboundCalls: { findAllByTenantIdAndRootExecutionId }, log },
      TREE,
    );
    await bookCompletedTreePrices({ costLedger: { saveAll }, log }, TREE);
    await bookDepsTreePrices({ log }, TREE);
    expect(findAllByTenantIdAndRootExecutionId).not.toHaveBeenCalled();
    expect(saveAll).not.toHaveBeenCalled();
  });

  it("books only Completed readable priced calls through bookDepsTreePrices", async () => {
    const { log } = makeLog();
    const saveAll = vi.fn().mockResolvedValue(undefined);
    const findAllByTenantIdAndRootExecutionId = vi.fn().mockResolvedValue([
      pricedCall({ idempotencyKey: "k-pending", status: OutboundCallStatus.Pending }),
      pricedCall({ idempotencyKey: "k-unreadable", unreadable: true }),
      pricedCall({
        idempotencyKey: "k-good",
        cost: {
          usd: 2,
          ledgerId: "outbound:k-good:price",
          service: "outbound:bank",
          counters: [COUNTER],
        },
      }),
    ]);

    await bookDepsTreePrices(
      {
        budgets: { ledger: { saveAll } },
        compensation: { outboundCalls: { findAllByTenantIdAndRootExecutionId } },
        log,
      },
      TREE,
    );
    expect(findAllByTenantIdAndRootExecutionId).toHaveBeenCalledWith("default", "root-1");
    expect(saveAll).toHaveBeenCalledTimes(1);
    expect(saveAll).toHaveBeenCalledWith(
      [COUNTER],
      [expect.objectContaining({ ledgerId: "outbound:k-good:price", costUsd: usd(2) })],
    );
  });
});
