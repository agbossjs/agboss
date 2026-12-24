import type { EffectKey } from "../../infrastructure/fenced-effect.repository.js";
import {
  OutboundCallStatus,
  type OutboundCallRecord,
  type OutboundCallSettlement,
  type OutboundCallSettling,
} from "../../infrastructure/outbound-call.repository.js";
import { intentOf, type OutboundCallTarget } from "./outbound-call-data.js";
import { PENDING } from "./outbound-call-race.cases.js";

/** What the contracts settle outbound calls with (#1843). */

export const FAILURE = { name: "SettledError", code: "settled", message: "it was not executed" };

export const SETTLED: OutboundCallSettlement = {
  outcome: "not-executed",
  settledAt: "2026-01-01T00:00:00.000Z",
  actor: { id: "operator-1", orgId: "org-1" },
  reason: "the bank has no such payment",
};

/** An operator's "not-executed" of `key`'s first attempt, read while it was pending. */
export const settlingOf = (
  key: EffectKey,
  overrides: Partial<OutboundCallSettling> = {},
): OutboundCallSettling => ({
  tenantId: key.tenantId,
  idempotencyKey: intentOf(key).idempotencyKey,
  expected: PENDING,
  ending: { status: OutboundCallStatus.Failed, failure: FAILURE },
  settlement: SETTLED,
  expiresAt: null,
  ...overrides,
});

/** The call of `key`, read by the key it was sent with. */
export const sentBy = (
  stores: OutboundCallTarget,
  key: EffectKey,
  tenantId = key.tenantId,
): Promise<OutboundCallRecord | undefined> =>
  stores.calls.findByTenantIdAndIdempotencyKey(tenantId, intentOf(key).idempotencyKey);

/** An operator's settlement as `settlingOf` takes it: why, and by whom when that matters. */
export const settledBecause = (
  reason: string,
  actor?: OutboundCallSettlement["actor"],
): Pick<OutboundCallSettling, "settlement"> => ({
  settlement: {
    outcome: SETTLED.outcome,
    settledAt: SETTLED.settledAt,
    reason,
    ...(actor === undefined ? {} : { actor }),
  },
});
