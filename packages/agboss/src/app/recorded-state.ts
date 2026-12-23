import { DEFAULT_CONTEXT_VALUES } from "../flow/context/context-values.js";
import type { ExecutionStateType } from "../flow/runtime/state.js";

/** The channels a record reads. */
export type RecordedState = Pick<
  ExecutionStateType,
  | "start"
  | "startInput"
  | "startedAt"
  | "contexts"
  | "path"
  | "scope"
  | "outdatedValues"
  | "lastError"
  | "finish"
  | "output"
  | "usage"
  | "children"
  | "compensations"
  | "toolCalls"
  | "retrievals"
  | "actionCalls"
  | "a2aCalls"
  | "fileTranscripts"
  | "stepRecords"
  | "launches"
  | "handledErrors"
>;

/** Those channels as a state before its first write holds them. */
export const EMPTY_STATE: RecordedState = {
  start: "",
  startInput: undefined,
  startedAt: "",
  contexts: DEFAULT_CONTEXT_VALUES,
  path: [],
  scope: {},
  outdatedValues: [],
  lastError: null,
  finish: "",
  output: undefined,
  usage: [],
  children: [],
  compensations: [],
  toolCalls: [],
  retrievals: [],
  actionCalls: [],
  a2aCalls: [],
  fileTranscripts: {},
  stepRecords: [],
  launches: [],
  handledErrors: [],
};
