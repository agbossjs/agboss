import { ForkError } from "../core/error-families/fork-errors.js";
import type { ExecutionHistoryRecord } from "../infrastructure/execution-history-types.js";
import {
  environmentNameOf,
  vouchedRecordOf,
  type ExportedExecutionRecord,
  type RecordSealKeys,
} from "../infrastructure/record-seal.js";
import { ErasureKind } from "../infrastructure/execution-erasure.js";
import type { ExecutionLeaseRepository } from "../infrastructure/execution-lease-contract.js";
import type { BuiltApp } from "./create-app.js";

/**
 * What a live fork may take from its caller (#1621): a record of this application under its seal. Whoever can write the file
 * could otherwise claim an approval, a payment made or a colleague's words, and the fork would act on them.
 */

/** What the seals are checked with; `undefined` when the application has no key: one of the instance's own vouches for nothing. */
function sealKeysOf([workflow]: readonly BuiltApp[]): RecordSealKeys | undefined {
  const pii = workflow?.deps.pii;
  return pii === undefined || pii.isInstanceKey
    ? undefined
    : { key: pii.fieldKey, previousKey: pii.previousFieldKey };
}

/**
 * `given` as its seal vouches for it, for the owner the caller was checked to be; `undefined` when it has no valid one. Two
 * applications may share a secret: a seal vouches for the one that wrote the record, whose name is under it.
 */
export function vouchedOf(
  workflows: readonly BuiltApp[],
  given: ExportedExecutionRecord,
  ownerId: string | undefined,
): ExecutionHistoryRecord | undefined {
  const keys = sealKeysOf(workflows);
  const application = workflows[0]?.deps.contexts?.application;
  if (keys === undefined || application === undefined) return undefined;
  const environment = environmentNameOf(application.profiles);
  const record = vouchedRecordOf(given, keys, { environment, ownerId });
  return record?.application.name === application.name ? record : undefined;
}

/** What says whether a tree was erased: its fence row, which outlives everything else of it. */
export type ErasureMarks = Pick<ExecutionLeaseRepository, "treesOfScope">;

const PAGE = 200;

type Kept = Pick<ExecutionHistoryRecord, "tenantId" | "threadId" | "executionId">;

/** The trees of a thread by their root, each with whether an erasure took it: read once for every record a fork is made of. */
async function markedTreesOf(
  marks: ErasureMarks,
  { tenantId, threadId }: Kept,
): Promise<ReadonlyMap<string, boolean>> {
  const scope = { kind: ErasureKind.Thread, tenantId, threadId } as const;
  const trees = new Map<string, boolean>();
  let after: string | undefined;
  do {
    const page = await marks.treesOfScope(scope, { after, limit: PAGE });
    for (const tree of page.items) trees.set(tree.rootExecutionId, tree.isErased);
    after = page.next;
  } while (after !== undefined);
  return trees;
}

/**
 * Refuses a kept source an erasure took: `fork.source-not-found`, as for any other that is gone.
 */
export async function assertKept(marks: ErasureMarks, record: Kept): Promise<void> {
  if ((await markedTreesOf(marks, record)).get(record.executionId) === true)
    throw new ForkError.SourceNotFound({ executionId: record.executionId });
}

/**
 * Refuses an export older than an erasure: `fork.outdated-export` names the first of `records` — the source and the turns of
 * its thread, which the fork's agents remember — that was erased since. None is left out in silence, for the fork would
 * run on another conversation than the caller believes. A live fork also refuses one this application does not know: nobody can
 * say whether that was erased.
 */
export async function assertUpToDate(
  marks: ErasureMarks,
  records: readonly [Kept, ...Kept[]],
  isLive: boolean,
): Promise<void> {
  const trees = await markedTreesOf(marks, records[0]);
  const gone = records.find(({ executionId }) => trees.get(executionId) ?? isLive);
  if (gone !== undefined) throw new ForkError.OutdatedExport({ executionId: gone.executionId });
}
