import { joinedSpend } from "../finops/pass-spend.js";
import { CostReport } from "../finops/usage.js";
import { compensationRecordsOf } from "../flow/compensation.js";
import { withChildPauses } from "../flow/runtime/child-records.js";
import { maskedOwnRecords } from "../flow/runtime/child-own.js";
import type { ExecutionHistoryRecord } from "../infrastructure/execution-history.repository.js";
import type { TrustedMesh } from "../mesh/inbound-mesh.js";
import {
  ownValuesHidden,
  quotedValuesHidden,
  shownEntriesOf,
  shownErrorOf,
  type HideOwn,
} from "../pii/known-records.js";
import type { KnownContexts } from "../flow/context/context-values.js";
import { NOT_HIDDEN } from "../pii/hidden-on-failure.js";
import type { AppDeps } from "./app-deps.js";
import type { HistoryEnd } from "./history-end.js";
import { startedContextsOf, type RecordedState } from "./recorded-state.js";

/** What a history record keeps of the flow, and what hides the `sensitive` values the flow holds in its texts (#1763). */

/** Where a trusted mesh request came from (#398 PR 2): the claims its root kept. */
const originOf = (trusted: TrustedMesh | undefined) =>
  trusted === undefined ? {} : { origin: trusted.origin };

/** The part of the record the flow's state gives. */
type FlowPart = Pick<
  ExecutionHistoryRecord,
  | "path"
  | "scope"
  | "outdatedValues"
  | "actionCalls"
  | "a2aCalls"
  | "toolCalls"
  | "retrievals"
  | "steps"
  | "lastError"
  | "spend"
  | "children"
  | "pauses"
  | "compensations"
  | "fileTranscripts"
  | "origin"
>;

/** What the flow kept, as `{ includeRecord: true }` gives it, and where a trusted mesh request came from. */
export const recordPartOf = (
  deps: AppDeps,
  values: RecordedState,
  end: HistoryEnd,
  tenantId: string,
  hide: HideOwn,
): FlowPart => ({
  path: values.path,
  // the same mask a child's ended record keeps its own data by (#1586): its DTOs' `sensitive` fields never reach the store
  ...maskedOwnRecords(
    deps,
    {
      scope: Object.values(values.scope),
      outdatedValues: values.outdatedValues,
      actionCalls: values.actionCalls,
      a2aCalls: values.a2aCalls,
      toolCalls: values.toolCalls,
      retrievals: values.retrievals,
      steps: values.stepRecords,
    },
    tenantId,
    hide,
  ),
  ...(values.lastError === null ? {} : { lastError: shownErrorOf(values.lastError, hide) }),
  spend: CostReport.fromUsage(joinedSpend(values.usage, end.lostUsage ?? [])),
  // Stryker disable next-line ArrayDeclaration: equivalent — every EndedChildRecord has a string executionId, so ("Stryker was here").executionId (undefined) never matches
  children: withChildPauses(values.children, []),
  pauses: [],
  compensations: shownEntriesOf(compensationRecordsOf(values.compensations), hide),
  ...(Object.keys(values.fileTranscripts).length === 0
    ? {}
    : { fileTranscripts: values.fileTranscripts }),
  ...originOf(values.contexts.mesh?.trusted),
});

/** Nothing of a text is kept: it may quote a value nobody here knows. */
const nothingKept: HideOwn = (value) => (value === undefined ? undefined : NOT_HIDDEN);

/**
 * What hides the `sensitive` values the root holds, and those of a child whose error ended it, in its record's texts (#1763).
 * `known`: its contexts, where its checkpoint gives none. With neither, and a context that declares such a field, no text is kept.
 */
export function heldValuesHidden(
  deps: AppDeps,
  values: RecordedState,
  error: unknown,
  known: KnownContexts | undefined,
): HideOwn {
  const read = startedContextsOf(values) ?? known;
  if (read === undefined && deps.pii?.hasSensitiveContexts === true) return nothingKept;
  const contexts = read ?? values.contexts;
  const { startInput, scope, outdatedValues, output } = values;
  const { actionCalls, a2aCalls, toolCalls } = values;
  const held = [startInput, contexts, Object.values(scope), toolCalls];
  const own = ownValuesHidden(deps, [held, outdatedValues, actionCalls, a2aCalls, output]);
  const quoted = quotedValuesHidden(error);
  return (value) => quoted(own(value));
}
