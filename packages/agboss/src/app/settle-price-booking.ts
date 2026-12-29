import { serviceUsageOf } from "../components/spend-recorder.js";
import { StoreError } from "../core/error-families/store-errors.js";
import { errorRecordOf } from "../core/error-record.js";
import type { CostLedgerRepository } from "../infrastructure/cost-ledger.repository.js";
import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import {
  OutboundCallStatus,
  type OutboundCallRecord,
  type OutboundCallRepository,
  type OutboundCallSettlement,
} from "../infrastructure/outbound-call.repository.js";
import { usd } from "../units/index.js";

/** What booking a settled or completed call's declared price needs. */
export interface SettlePriceSurface {
  readonly costLedger?: Pick<CostLedgerRepository, "saveAll"> | undefined;
  readonly log: FrameworkLog;
}

/** What booking every completed priced call of a tree needs. */
export interface TreePriceSurface extends SettlePriceSurface {
  readonly outboundCalls?:
    Pick<OutboundCallRepository, "findAllByTenantIdAndRootExecutionId"> | undefined;
}

/** Whether a completed A2A call's stored result was refused before execution (and is therefore uncharged). */
export function isUnchargedStoredCall(call: OutboundCallRecord): boolean {
  if (call.cost?.ledgerId.startsWith("a2a:") !== true) return false;
  let parsed: unknown;
  try {
    // Stryker disable next-line StringLiteral: JSON.parse("null") yields null and JSON.parse("") throws leaving parsed undefined; both return false
    parsed = JSON.parse(call.result ?? "null");
  } catch {
    // no JSON: it says no refusal
  }
  return typeof parsed === "object" && parsed !== null && Reflect.get(parsed, "refused") === true;
}

function madeAtOf(call: OutboundCallRecord, fallback?: string): Date | undefined {
  const raw = call.endedAt ?? call.settlement?.settledAt ?? fallback;
  const parsed = new Date(raw ?? Number.NaN);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

/**
 * Books a completed/executed call's declared price once under its deterministic ledger id (#1843); whether it is in the
 * ledger now. A call that ended before what the ledger still keeps is refused there for good, booked before or not: said
 * as a warning and `false`, for asking again could only fail again and keep the tree from ever going on.
 */
export async function bookCallPriceOnce(
  surface: SettlePriceSurface,
  call: OutboundCallRecord,
  fallbackAt?: string,
): Promise<boolean> {
  if (surface.costLedger === undefined) return false;
  const cost = call.cost;
  if (cost === undefined || !Number.isFinite(cost.usd) || cost.usd <= 0) return false;
  if (cost.counters.length === 0 || isUnchargedStoredCall(call)) return false;
  const madeAt = madeAtOf(call, fallbackAt);
  if (madeAt === undefined) return false;
  try {
    await surface.costLedger.saveAll(cost.counters, [
      {
        ...serviceUsageOf({ service: cost.service, cost: usd(cost.usd) }),
        ledgerId: cost.ledgerId,
        madeAt,
        costUsd: usd(cost.usd),
      },
    ]);
    return true;
  } catch (error) {
    const subject = { executionId: call.executionId, tenantId: call.tenantId };
    if (error instanceof StoreError.LedgerEntryExpired) {
      const old = `outbound call "${call.name}" (${call.operation} on ${call.target}, key ${call.idempotencyKey}) ended before the entries the ledger keeps: its declared price is not booked again — if it never was, the budgets do not show it`;
      surface.log.warn("cost-ledger.booking-expired", old, subject);
      return false;
    }
    const { code } = errorRecordOf(error);
    const text = `outbound call "${call.name}" (${call.operation} on ${call.target}, key ${call.idempotencyKey}) was executed, but its declared price could not be booked (${code})`;
    surface.log.error("cost-ledger.booking-failed", text, subject);
    throw error;
  }
}

/**
 * Books a settled-as-executed call's declared price once under its deterministic ledger id (#1843).
 * Throws when booking fails so the caller never treats an unbooked settlement as complete; retries,
 * hold lifts, recovery and tree end also book idempotently by `cost.ledgerId`.
 */
export async function bookSettledCallPrice(
  surface: SettlePriceSurface,
  call: OutboundCallRecord,
  outcome: OutboundCallSettlement["outcome"],
  settledAt: string,
): Promise<void> {
  if (outcome !== "executed") return;
  await bookCallPriceOnce(surface, call, settledAt);
}

/**
 * Books every `Completed` priced call of `tree` idempotently by `cost.ledgerId` (#1843).
 * Recovers bookings lost to a crash or transient ledger error between `answerKept`/`settle` and `saveAll`.
 */
export async function bookCompletedTreePrices(
  surface: TreePriceSurface,
  tree: ExecutionTree,
): Promise<void> {
  if (surface.costLedger === undefined || surface.outboundCalls === undefined) return;
  const calls = await surface.outboundCalls.findAllByTenantIdAndRootExecutionId(
    tree.tenantId,
    tree.rootExecutionId,
  );
  for (const call of calls) {
    if (call.status !== OutboundCallStatus.Completed || call.unreadable === true) continue;
    await bookCallPriceOnce(surface, call);
  }
}

/** Books any completed priced calls recorded for `tree` using an app's `deps` surface (#1843). */
export function bookDepsTreePrices(
  deps: {
    readonly budgets?: { readonly ledger?: SettlePriceSurface["costLedger"] } | undefined;
    readonly compensation?:
      { readonly outboundCalls?: TreePriceSurface["outboundCalls"] } | undefined;
    readonly log: FrameworkLog;
  },
  tree: ExecutionTree,
): Promise<void> {
  return bookCompletedTreePrices(
    {
      costLedger: deps.budgets?.ledger,
      outboundCalls: deps.compensation?.outboundCalls,
      log: deps.log,
    },
    tree,
  );
}
