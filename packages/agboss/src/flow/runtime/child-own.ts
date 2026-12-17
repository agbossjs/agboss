import type { EndedChildRecord } from "./child-records.js";
import type { ExecutionStateType } from "./state.js";
import { carriedRecordsOf, type CarriedRecords } from "./carried-records.js";
import { maskedSensitiveValue, storedFieldMask } from "../../pii/final-output-mask.js";
import type { EndedChild } from "./child-exit.js";

/**
 * The records a child that ended keeps of its own run (#263, #395, #1586): from its state and from what its
 * failure carried of the visit that failed, and what of them outlives it with its DTOs' `sensitive` fields masked.
 */

/**
 * What a child's state holds of its own — its path, tool calls and steps (#395) and children — with
 * what its failure carries of the visit that failed (S6).
 */
export const ownRecordsOf = (
  state: ExecutionStateType | undefined,
  carried: CarriedRecords | undefined,
): Pick<
  EndedChildRecord,
  | "path"
  | "scope"
  | "outdatedValues"
  | "toolCalls"
  | "retrievals"
  | "actionCalls"
  | "a2aCalls"
  | "fileTranscripts"
  | "steps"
  | "children"
> => {
  const failed = carried ?? carriedRecordsOf(undefined);
  if (state === undefined)
    return {
      path: [],
      scope: [],
      outdatedValues: [],
      toolCalls: [...failed.toolCalls],
      retrievals: [...failed.retrievals],
      actionCalls: [...failed.actionCalls],
      a2aCalls: [...failed.a2aCalls],
      steps: [...failed.steps],
      children: [],
    };
  return {
    path: state.path,
    // what its actions read and gave and the files' transcriptions it made (#1586): a shadow replay answers from them
    scope: Object.values(state.scope),
    outdatedValues: state.outdatedValues,
    toolCalls: [...state.toolCalls, ...failed.toolCalls],
    retrievals: [...state.retrievals, ...failed.retrievals],
    actionCalls: [...state.actionCalls, ...failed.actionCalls],
    a2aCalls: [...state.a2aCalls, ...failed.a2aCalls],
    ...(Object.keys(state.fileTranscripts).length === 0
      ? {}
      : { fileTranscripts: state.fileTranscripts }),
    steps: [...state.stepRecords, ...failed.steps],
    children: state.children,
  };
};

/** What a child's own data outlives it as (#1586): its DTOs' `sensitive` fields masked, as its `input` and `output` are. */
export function maskedOwnOf(
  child: Pick<EndedChild, "stored" | "records">,
  own: ReturnType<typeof ownRecordsOf>,
): ReturnType<typeof ownRecordsOf> {
  const mask = storedFieldMask(child.stored?.pii);
  const hide = (value: unknown): unknown =>
    maskedSensitiveValue(child.records.graph.dtos, value, mask);
  const valueOf = <T extends { readonly value: unknown }>(record: T): T => ({
    ...record,
    value: hide(record.value),
  });
  const fieldsOf = <T extends { readonly input: unknown; readonly output?: unknown }>(
    call: T,
  ): T => ({
    ...call,
    input: hide(call.input),
    ...("output" in call ? { output: hide(call.output) } : {}),
  });
  return {
    ...own,
    ...(own.scope === undefined ? {} : { scope: own.scope.map(valueOf) }),
    ...(own.outdatedValues === undefined
      ? {}
      : { outdatedValues: own.outdatedValues.map(valueOf) }),
    ...(own.actionCalls === undefined ? {} : { actionCalls: own.actionCalls.map(fieldsOf) }),
    ...(own.a2aCalls === undefined ? {} : { a2aCalls: own.a2aCalls.map(fieldsOf) }),
  };
}
