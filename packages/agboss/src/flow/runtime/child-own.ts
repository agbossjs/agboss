import type { EndedChildRecord } from "./child-records.js";
import type { ExecutionStateType } from "./state.js";
import { carriedRecordsOf, type CarriedRecords } from "./carried-records.js";
import { currentTenantId } from "../../pii/observed-value.js";
import { storedFieldMask, summaryScopeOf } from "../../pii/final-output-mask.js";
import type { EndedChild } from "./child-exit.js";
import type { PiiRuntime } from "../../pii/runtime.js";
import { maskedA2ACallOf } from "../../pii/a2a-call-mask.js";
import { maskedSensitiveValue } from "../../pii/sensitive-parts.js";
import { hiddenOr, NOT_HIDDEN } from "../../pii/hidden-on-failure.js";
import { recordDtosOf } from "../../pii/record-dtos.js";
import { ownValuesHidden, shownEntriesOf, type HideOwn } from "../../pii/known-records.js";
import { toolDtoMapOf, type RecordNamesDeps } from "../../pii/sensitive-names.js";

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
 * the fields' names alone (`maskedA2ACallOf`, #1763), a tool call's by its tools' own DTOs. The scope's and the actions' values were checked against their DTOs,
 * which keeps no undeclared field at any depth. Without a PII runtime every such field is its placeholder. Then `hideOwn`: a
 * value the execution holds in such a field is hidden wherever another text of its records quotes it.
 */
export function maskedOwnRecords<T extends Own>(
  deps: RecordNamesDeps & { readonly pii?: PiiRuntime | undefined },
  own: T,
  tenantId: string,
  hideOwn: HideOwn = ownValuesHidden(deps, own),
): T {
  const mask = storedFieldMask(deps.pii);
  const summaryScope = summaryScopeOf(deps, tenantId);
  const dtos = recordDtosOf(deps.graph);
  const hideIn = (classes: typeof dtos, value: unknown): unknown =>
    hiddenOr(
      () => maskedSensitiveValue(classes, value, mask, summaryScope),
      () => NOT_HIDDEN,
    );
  const hide = (value: unknown): unknown => hideIn(dtos, value);
  const toolDtos = toolDtoMapOf(deps.graph);
  const valueOf = <V extends { readonly value: unknown }>(record: V): V => ({
    ...record,
    value: hide(record.value),
  });
  const fieldsOf =
    (classes: typeof dtos) =>
    <V extends { readonly input: unknown; readonly output?: unknown }>(call: V): V => ({
      ...call,
      input: hideIn(classes, call.input),
      ...("output" in call ? { output: hideIn(classes, call.output) } : {}),
    });
  const { scope, outdatedValues, actionCalls, a2aCalls, toolCalls, retrievals, steps } = own;
  const shown = <V extends object>(entries: readonly V[]): V[] => shownEntriesOf(entries, hideOwn);
  return {
    ...own,
    ...(scope && { scope: shown(scope.map(valueOf)) }),
    ...(outdatedValues && { outdatedValues: shown(outdatedValues.map(valueOf)) }),
    ...(actionCalls && { actionCalls: shown(actionCalls.map(fieldsOf(dtos))) }),
    ...(a2aCalls && { a2aCalls: shown(a2aCalls.map(maskedA2ACallOf(deps, tenantId))) }),
    ...(toolCalls && { toolCalls: shown(toolCalls.map(fieldsOf(toolDtos))) }),
    ...(retrievals && { retrievals: shown(retrievals) }),
    ...(steps && { steps: shown(steps) }),
  };
}

/** What masks a child's own data. */
const ownDepsOf = ({ records, stored }: Pick<EndedChild, "stored" | "records">) => ({
  graph: records.graph,
  pii: stored?.pii,
  contexts: stored?.contexts,
});

/** What hides the values a child holds — its input and its contexts among them — in its records and in its failure's text. */
export const childValuesHidden = (
  child: Pick<EndedChild, "stored" | "records">,
  state: ExecutionStateType | undefined,
  own: ReturnType<typeof ownRecordsOf>,
): HideOwn => ownValuesHidden(ownDepsOf(child), [own, state?.startInput, state?.contexts]);

/** What a child's own data outlives it as (#1586). */
export const maskedOwnOf = (
  child: Pick<EndedChild, "stored" | "records">,
  own: ReturnType<typeof ownRecordsOf>,
  hideOwn: HideOwn = childValuesHidden(child, undefined, own),
): ReturnType<typeof ownRecordsOf> =>
  // a child belongs to its root's tenant: the step that records it runs in it
  maskedOwnRecords(ownDepsOf(child), own, currentTenantId(), hideOwn);
