import { baselineItemIdOf, ChangeKind, type VerifiedRecord } from "@agboss/core/internal";
import type { CompactBaselineSection } from "./baseline-compact.js";
import type { ActiveWaiver } from "./baseline-ratchet.js";

/**
 * The waivers of the ledger (#1467 `ChangeKind.Waiver`, #864): a time-boxed loosening of a suite's baseline
 * that a signature allowed, recording the metric as it was (`preLooseningMetric`). It is in force while its
 * record is the head of its chain and `expiresAt` is ahead; one with no expiry is no waiver (a loosening is
 * never open-ended). After it expires the baseline is expected to be restored: a metric still worse than the
 * waiver recorded is a finding, checked every time, until it is restored or signed again.
 */

/** What the waivers are read from: a verified ledger's records, by id. */
export type WaiverRecord = Pick<VerifiedRecord, "entry"> & {
  readonly signer: Pick<VerifiedRecord["signer"], "status">;
  readonly batch: Pick<VerifiedRecord["batch"], "timestamp">;
};

export interface WaiverLedger {
  readonly records: ReadonlyMap<string, WaiverRecord>;
}

/** The longest a loosening may stay open after the batch that signed it: 90 days, never open-ended. */
export const MAX_WAIVER_DAYS = 90;

/** The records at the head of an item's chain: those no other record replaces. */
function headsOf(ledger: WaiverLedger, itemId: string): readonly WaiverRecord[] {
  const replaced = new Set(
    [...ledger.records.values()].flatMap((one) => one.entry.previousRecordIds),
  );
  return [...ledger.records.values()].filter(
    (one) => one.entry.itemId === itemId && !replaced.has(one.entry.recordId),
  );
}

/** The item id of a suite's baseline in the ledger. */
export { baselineItemIdOf };

const isMetricRecord = (value: unknown): value is Readonly<Record<string, number>> =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  Object.values(value).every((one) => typeof one === "number" && Number.isFinite(one));

interface Waiver extends Omit<ActiveWaiver, "expiresAt"> {
  readonly expiresAt?: string;
  /** Signed by a key the registry has since revoked: never in force. */
  readonly isRevoked: boolean;
  /** The latest expiry the batch that signed it allows. */
  readonly horizon: number;
}

function waiverOf(record: WaiverRecord): Waiver | undefined {
  const { entry } = record;
  if (entry.changeKind !== ChangeKind.Waiver || !isMetricRecord(entry.preLooseningMetric))
    return undefined;
  return {
    recordId: entry.recordId,
    preLooseningMetric: entry.preLooseningMetric,
    ...(entry.expiresAt === undefined ? {} : { expiresAt: entry.expiresAt }),
    isRevoked: record.signer.status === "revoked",
    horizon: Date.parse(record.batch.timestamp) + MAX_WAIVER_DAYS * 86_400_000,
  };
}

/** Every waiver a suite's baseline has in the ledger, in force or not, each with its expiry. */
function waiversOf(ledger: WaiverLedger, suite: string): readonly Waiver[] {
  return headsOf(ledger, baselineItemIdOf(suite))
    .map(waiverOf)
    .filter((one) => one !== undefined);
}

const isLive = (expiresAt: string | undefined, now: Date): boolean => {
  if (expiresAt === undefined) return false;
  const at = Date.parse(expiresAt);
  return Number.isFinite(at) && at > now.getTime();
};

/** The waivers of a suite's baseline in force at `now`: signed by a key that still stands, within the horizon. */
export function activeWaiversOf(
  ledger: WaiverLedger | undefined,
  suite: string,
  now: Date,
): readonly ActiveWaiver[] {
  if (ledger === undefined) return [];
  return waiversOf(ledger, suite).flatMap((one) =>
    one.expiresAt !== undefined &&
    !one.isRevoked &&
    isLive(one.expiresAt, now) &&
    Date.parse(one.expiresAt) <= one.horizon
      ? [
          {
            recordId: one.recordId,
            expiresAt: one.expiresAt,
            preLooseningMetric: one.preLooseningMetric,
          },
        ]
      : [],
  );
}

/** The metric of a section as a waiver records it: totals over its cases, the way the ratchet reads them. */
export function metricsOfSection(
  section: CompactBaselineSection,
): Readonly<Record<string, number>> {
  const runs = section.cases.reduce((sum, one) => sum + one.executed, 0);
  const total = (pick: (one: (typeof section.cases)[number]) => number): number =>
    section.cases.reduce((sum, one) => sum + pick(one) * one.executed, 0);
  return {
    cost: total((one) => one.metrics?.usd ?? 0),
    tokens: total((one) => one.metrics?.tokens ?? 0),
    latency: total((one) => one.metrics?.latencyMs ?? 0),
    "retry-rate": runs === 0 ? 0 : total((one) => one.metrics?.retryRate ?? 0) / runs,
    "pass-rate":
      section.cases.length === 0
        ? 1
        : section.cases.filter((one) => one.passHatK === true).length / section.cases.length,
  };
}

/** A waiver that expired and whose loosening is still there: the baseline was not restored. */
export interface ExpiredWaiverFinding {
  readonly recordId: string;
  readonly metric: string;
  readonly was: number;
  readonly now: number;
  readonly expiredAt: string;
}

/** Whether `now` is worse than `was` for a metric: more cost, tokens, latency or retries, a lower pass rate. */
const isWorse = (metric: string, was: number, now: number): boolean =>
  metric === "pass-rate" ? now < was - 1e-9 : now > was * (1 + 1e-9) + 1e-12;

/**
 * The waivers of a suite that expired while the baseline is still worse than they recorded — every check
 * reports them, until the metric is restored or a new waiver is signed.
 */
export function expiredWaiverFindingsOf(
  ledger: WaiverLedger | undefined,
  suite: string,
  section: CompactBaselineSection | undefined,
  now: Date,
): readonly ExpiredWaiverFinding[] {
  if (ledger === undefined || section === undefined) return [];
  const current = metricsOfSection(section);
  return waiversOf(ledger, suite).flatMap((one) => {
    if (one.expiresAt === undefined || isLive(one.expiresAt, now)) return [];
    const { recordId, expiresAt } = one;
    return Object.entries(one.preLooseningMetric).flatMap(([metric, was]) => {
      const here = current[metric];
      return here !== undefined && isWorse(metric, was, here)
        ? [{ recordId, metric, was, now: here, expiredAt: expiresAt }]
        : [];
    });
  });
}
