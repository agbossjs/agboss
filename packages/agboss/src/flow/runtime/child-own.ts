import type { EndedChildRecord } from "./child-records.js";
import type { ExecutionStateType } from "./state.js";
import { carriedRecordsOf, type CarriedRecords } from "./carried-records.js";
import { currentTenantId } from "../../pii/observed-value.js";
import {
  maskedSensitiveValue,
  storedFieldMask,
  summaryScopeOf,
} from "../../pii/final-output-mask.js";
import type { EndedChild } from "./child-exit.js";
import type { PiiRuntime } from "../../pii/runtime.js";
import { maskedA2ACallOf } from "../../pii/a2a-call-mask.js";
import { recordDtosOf } from "../../pii/record-dtos.js";
import type { RecordNamesDeps } from "../../pii/sensitive-names.js";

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

/** What an execution's own data outlives it as (#1586): its DTOs' `sensitive` fields masked, as its `input` and `output` are. */
type Own = Partial<ReturnType<typeof ownRecordsOf>>;

/**
 * The one mask of a record's own data, for a root's history record and for a child's ended record alike: the scope's
 * and outdated values' values and each action's `input` and `output` with the `sensitive` fields of `graph`'s DTOs and of
 * its A2A peers' contract DTOs (`recordDtosOf`, review-014 B2) through the stored field mask of `pii`; each A2A call by
 * the fields' names alone (`maskedA2ACallOf`, #1763). The scope's and the actions' values were checked against their DTOs,
 * which keeps no undeclared field at any depth. Without a PII runtime every such field is its placeholder.
 */
export function maskedOwnRecords<T extends Own>(
  deps: RecordNamesDeps & { readonly pii?: PiiRuntime | undefined },
  own: T,
  tenantId: string,
): T {
  const mask = storedFieldMask(deps.pii);
  const summaryScope = summaryScopeOf(deps, tenantId);
  const dtos = recordDtosOf(deps.graph);
  const hide = (value: unknown): unknown => maskedSensitiveValue(dtos, value, mask, summaryScope);
  const valueOf = <V extends { readonly value: unknown }>(record: V): V => ({
    ...record,
    value: hide(record.value),
  });
  const fieldsOf = <V extends { readonly input: unknown; readonly output?: unknown }>(
    call: V,
  ): V => ({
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
    ...(own.a2aCalls === undefined
      ? {}
      : { a2aCalls: own.a2aCalls.map(maskedA2ACallOf(deps, tenantId)) }),
  };
}

/** What a child's own data outlives it as (#1586). */
export const maskedOwnOf = (
  child: Pick<EndedChild, "stored" | "records">,
  own: ReturnType<typeof ownRecordsOf>,
): ReturnType<typeof ownRecordsOf> =>
  maskedOwnRecords(
    {
      graph: child.records.graph,
      pii: child.stored?.pii,
      contexts: child.stored?.contexts,
    },
    own,
    // a child belongs to its root's tenant: the step that records it runs in it
    currentTenantId(),
  );
