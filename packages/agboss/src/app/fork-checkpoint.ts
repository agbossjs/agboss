import { isFileDescriptor } from "../a2a/files/a2a-file-scrub.js";
import { isDtoOrPlainObject, likeOriginal } from "../dto/plain.js";
import { ExecutionHistoryStatus } from "../infrastructure/execution-history-types.js";
import type { ExecutionHistoryRecord } from "../infrastructure/execution-history-types.js";
import { ExecutionRecordRepository } from "../infrastructure/execution-record.repository.js";
import { FileRepository } from "../infrastructure/file.repository.js";
import { OutboundCallRepository } from "../infrastructure/outbound-call.repository.js";
import { systemClock } from "../infrastructure/clock.js";
import { NO_OBSERVABILITY_MASK } from "../pii/observability-mask.js";
import type { AppDeps } from "./app-deps.js";
import { keptValuesOf } from "./checkpoint-readable.js";
import { historyRecordOf, type ExecutionRecordSources } from "./execution-history.js";
import { answeredRecordOf, maskedRecordOf } from "./history-masked.js";
import type { RecordedState } from "./recorded-state.js";
import type { TreeState } from "./tree-move-types.js";

/**
 * The record of an execution that rests paused or held, made of its checkpoint as it stands (#1621): what a fork of a
 * live execution starts from. It only reads — no lease is taken, no pause answered, nothing of the tree written.
 */

/** What a record of the workflow is made with: its keeper's sources, or the same ones where no history is kept. */
const sourcesOf = (deps: AppDeps): ExecutionRecordSources => {
  if (deps.executionHistory !== undefined) return deps.executionHistory;
  const application = deps.contexts?.application;
  if (application === undefined)
    throw new TypeError("a fork needs an application instance: this app was not built with one");
  return {
    application,
    clock: deps.clock ?? systemClock,
    mask: deps.pii?.observability ?? NO_OBSERVABILITY_MASK,
    // the store of an application instance is the whole contract
    answers: deps.container.get(ExecutionRecordRepository),
    outboundCalls: deps.container.get(OutboundCallRepository),
  };
};

/** A value with each of its stored files inline: a file is its execution's, and the fork is another one. */
async function withFileBytes(deps: AppDeps, tenantId: string, value: unknown): Promise<unknown> {
  if (isFileDescriptor(value)) {
    if (value.fileId === undefined) return value;
    const { fileId, ...rest } = value;
    const bytes = await deps.container.get(FileRepository).findBytes({ tenantId, fileId });
    return bytes === undefined
      ? value
      : likeOriginal(value, { ...rest, inline: Buffer.from(bytes).toString("base64") });
  }
  if (Array.isArray(value))
    return Promise.all(value.map((item: unknown) => withFileBytes(deps, tenantId, item)));
  if (!isDtoOrPlainObject(value)) return value;
  const entries = Object.entries(value).map(
    async ([key, item]) => [key, await withFileBytes(deps, tenantId, item)] as const,
  );
  return likeOriginal(value, Object.fromEntries(await Promise.all(entries)));
}

/** The record with the values of the checkpoint as they are: only for a caller that asked for them (`surrogatePii: false`). */
async function rawRecordOf(
  deps: AppDeps,
  record: ExecutionHistoryRecord,
  values: RecordedState,
): Promise<ExecutionHistoryRecord> {
  const { tenantId } = record;
  const withFiles = async <T extends { readonly value: unknown }>(one: T): Promise<T> => ({
    ...one,
    value: await withFileBytes(deps, tenantId, one.value),
  });
  return {
    ...record,
    input: await withFileBytes(deps, tenantId, values.startInput),
    scope: await Promise.all(Object.values(values.scope).map(withFiles)),
    outdatedValues: await Promise.all(values.outdatedValues.map(withFiles)),
  };
}

/**
 * The live record of the tree at `state`: masked as its history is, or raw. What its nodes were is not in it: the checkpoint does
 * not say, and what they are now proves nothing of what ran.
 */
export async function liveRecordOf(
  deps: AppDeps,
  state: TreeState,
  isRaw: boolean,
): Promise<ExecutionHistoryRecord> {
  const sources = sourcesOf(deps);
  const { values, flag } = await keptValuesOf(deps, state);
  const end = { status: ExecutionHistoryStatus.Paused };
  const record = { ...historyRecordOf(deps, sources, state, values, end), ...flag };
  // raw or masked, it says what was approved and what was sent
  return isRaw
    ? rawRecordOf(deps, await answeredRecordOf(deps, sources, record), values)
    : maskedRecordOf(deps, sources, record);
}
