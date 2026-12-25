import { dataMapOf, ErasureAction } from "../infrastructure/data-map.js";
import {
  ErasureKind,
  type ErasureScope,
  type StoreErasure,
} from "../infrastructure/execution-erasure.js";
import { isRecord, parsedJson } from "./erase-json.js";
import { SAMPLE, selectorText, type Census } from "./erase-scope.js";
import type {
  EraseReport,
  EraseStatus,
  ForkErasure,
  KeptReport,
  StoreReport,
} from "./erase-types.js";
import { targetOf } from "./store-call-bound.js";
import type { AddedAbandon } from "./erase-options.js";
import type { Waiting } from "./erase-waiting.js";

/** The progress of a job and the report it ends in (#1471, ADR-0037): counts and opaque ids only. */

/** What a progress record of a job holds (JSON, no payload). */
export interface Progress {
  readonly cancelled: number;
  readonly stores: Readonly<Record<string, StoreReport>>;
  readonly unfinishedUndo: readonly string[];
  /** Roots the last attempt could not mark erased: shown until every tree is marked, never in a final report. */
  readonly unmarked?: readonly string[] | undefined;
  /** A job still blocked: how long the recovery sweep's looks have waited for its undos. */
  readonly waiting?: Waiting | undefined;
  /** When every tree was marked, of a request that has any: it completes a lease later (`erase-holders.ts`). */
  readonly markedAt?: number | undefined;
  /** `abandonUndo` that a later call added to the open request. */
  readonly abandon?: AddedAbandon | undefined;
  /** The forks' threads and the request of each (#1621), as they were last looked at. */
  readonly forks?: readonly ForkErasure[] | undefined;
  /** Every store of the selector itself is done: what is left is to wait for the forks. */
  readonly isOwnErased?: boolean | undefined;
}

export const EMPTY: Progress = { cancelled: 0, stores: {}, unfinishedUndo: [] };

export function progressOf(state: string): Progress {
  const parsed = parsedJson(state);
  return isProgress(parsed) ? parsed : EMPTY;
}

/** A progress record: its counter, its stores by name and its roots whose undo has not drained. */
function isProgress(value: unknown): value is Progress {
  return (
    isRecord(value) &&
    typeof value.cancelled === "number" &&
    isRecord(value.stores) &&
    Array.isArray(value.unfinishedUndo) &&
    isAbsentOr(Array.isArray, value.unmarked) &&
    isAbsentOr((at) => typeof at === "number", value.markedAt) &&
    isAbsentOr(isWaiting, value.waiting) &&
    isAbsentOr(isAdded, value.abandon) &&
    isAbsentOr(Array.isArray, value.forks) &&
    isAbsentOr((done) => typeof done === "boolean", value.isOwnErased)
  );
}

const isAbsentOr = (is: (value: unknown) => boolean, value: unknown): boolean =>
  value === undefined || is(value);

const isAdded = (value: unknown): value is AddedAbandon =>
  isRecord(value) &&
  (value.undoDrainTimeout === undefined || typeof value.undoDrainTimeout === "number");

const isWaiting = (value: unknown): value is Waiting =>
  isRecord(value) &&
  typeof value.since === "number" &&
  typeof value.lookedAt === "number" &&
  Array.isArray(value.untold);

export const reportOf = (store: StoreErasure): StoreReport => ({
  erased: store.erased,
  tombstoned: store.tombstoned,
  cleared: store.cleared,
  notSelected: store.notSelected,
});

/** What stays and why, from the stores' data maps. */
export function keptOf(surface: {
  readonly stores: Readonly<Record<string, object>>;
}): readonly KeptReport[] {
  return Object.entries(surface.stores).flatMap(([store, one]) =>
    Object.entries(dataMapOf(targetOf(one).constructor)?.collections ?? {}).flatMap(
      ([collection, found]) =>
        found.erasure === ErasureAction.Keep
          ? [
              {
                store,
                collection,
                why: "opaque ids, fence state, amounts or marks: no personal data",
              },
            ]
          : [],
    ),
  );
}

const NOTICE_OWNER =
  "identities recorded as actors in other owners' executions (who answered a pause, who was assigned, who gave a command) are not selected by an owner: anonymise each with the actor selector";

/** The trees no key and no record reaches: said, so an owner's or a thread's erasure never reads as complete over them. */
const noticeNotSelected = (scope: ErasureScope, count: number): string =>
  `${String(count)} execution ${count === 1 ? "tree" : "trees"} of this tenant carry neither the ${
    scope.kind === ErasureKind.Owner ? "owner" : "thread"
  } this request names nor a record that ties them to one (they were started without it): ${
    scope.kind === ErasureKind.Owner ? "an owner" : "a thread"
  }'s erasure does not select them, a tenant erasure does`;

export function reported(
  scope: ErasureScope,
  job: { readonly jobId: string; readonly status: EraseStatus },
  parts: {
    readonly progress: Progress;
    readonly census: Census;
    readonly kept: readonly KeptReport[];
  },
): EraseReport {
  const { progress, census } = parts;
  return {
    jobId: job.jobId,
    status: job.status,
    selector: {
      tenantId: scope.tenantId,
      ...(scope.kind === ErasureKind.Owner ? { ownerId: scope.ownerId } : {}),
      ...(scope.kind === ErasureKind.Thread ? { threadId: scope.threadId } : {}),
    },
    trees: { total: census.total, cancelled: progress.cancelled, notSelected: census.notSelected },
    stores: progress.stores,
    kept: parts.kept,
    unfinishedUndo: [...new Set([...progress.unfinishedUndo, ...(progress.unmarked ?? [])])],
    forks: progress.forks ?? [],
    notices: [
      ...(scope.kind === ErasureKind.Owner ? [NOTICE_OWNER] : []),
      ...(census.notSelected > 0 ? [noticeNotSelected(scope, census.notSelected)] : []),
    ],
    outOfReach: {
      tracingBackend: true,
      logs: true,
      backups: true,
      inFlightObjectStoragePuts: true,
      gitEvalCases: {
        selector: selectorText(scope),
        erasedExecutionCount: census.total,
        erasedThreadCount: census.threads.size,
        sampleExecutionIds: census.executions.slice(0, SAMPLE),
        sampleThreadIds: [...census.threads].slice(0, SAMPLE),
        truncated: census.total > SAMPLE || census.threads.size > SAMPLE,
      },
    },
  };
}
