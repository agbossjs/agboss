import type { ExecutionLease } from "../../infrastructure/execution-lease.repository.js";
import { leaseOf } from "./fenced-effect-data.js";
import { CanaryLedger, SUBJECTS, type ErasureStores, type Subject } from "./erasure-data.js";
import {
  plantCheckpoints,
  plantFencedEffects,
  plantOutboundCalls,
} from "./erasure-plant-effects.js";
import { plantStickyPin } from "./erasure-plant-experiments.js";
import { plantReflection } from "./erasure-plant-reflection.js";
import { plantRootQueue } from "./erasure-plant-root-queue.js";
import { plantPausedRun, plantPauses, plantRecords } from "./erasure-plant-records.js";
import { plantPolledPause } from "./erasure-plant-polls.js";
import { plantSteer } from "./erasure-plant-steer.js";
import { plantSchedule } from "./erasure-plant-schedule.js";
import { plantExecutionStream } from "./erasure-plant-stream.js";
import {
  plantChildQueue,
  plantHistory,
  plantLeases,
  plantMessages,
  plantTree,
} from "./erasure-plant-services.js";

/**
 * The plan of the erasure contract (#1472): in every field of every record each store of the set can hold — written through
 * the store's own API, for each of the four trees (two tenants, two owners each) — a canary no other field and no other tree
 * shares, so a sweep of the raw rows later says whose value, written through which field, is still there.
 */

/** Plants one tree of `subject` in every store `stores` has. */
export async function plantSubject(
  stores: ErasureStores,
  subject: Subject,
  ledger: CanaryLedger,
): Promise<ExecutionLease> {
  await plantLeases(stores, subject, ledger);
  const lease = await leaseOf(
    { leases: stores.leases },
    subject.rootExecutionId,
    undefined,
    subject.tenantId,
  );
  await plantFencedEffects(stores, subject, lease, ledger);
  await plantOutboundCalls(stores, subject, lease, ledger);
  await plantCheckpoints(stores, subject, ledger);
  await plantPausedRun(stores, subject, ledger);
  await plantRecords(stores, subject, ledger);
  await plantSteer(stores, subject, ledger);
  await plantPauses(stores, subject, ledger);
  await plantPolledPause(stores, subject, ledger);
  await plantTree(stores, subject, ledger);
  await plantChildQueue(stores, subject, ledger);
  await plantRootQueue(stores, subject, ledger);
  await plantStickyPin(stores, subject, ledger);
  await plantReflection(stores, subject, ledger);
  await plantExecutionStream(stores, subject, ledger);
  await plantSchedule(stores, subject, ledger);
  await plantMessages(stores, subject, ledger);
  await plantHistory(stores, subject, ledger);
  return lease;
}

/** The whole plan: the four trees; the first lease of each, by root execution id. */
export async function plantAll(
  stores: ErasureStores,
  ledger: CanaryLedger,
): Promise<ReadonlyMap<string, ExecutionLease>> {
  const leases = new Map<string, ExecutionLease>();
  for (const subject of SUBJECTS)
    leases.set(subject.rootExecutionId, await plantSubject(stores, subject, ledger));
  return leases;
}
