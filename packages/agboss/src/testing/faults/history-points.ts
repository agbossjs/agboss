import type {
  ExecutionFeedbackEntry,
  ExecutionHistoryRecord,
} from "../../infrastructure/execution-history.repository.js";
import { StoreHoldPoint, type StoreMethod } from "../holds/store-points.js";

/** The history store's save (the record of a root, by its execution) and the feedback appended to it. */
export const HISTORY_METHODS: Readonly<Record<string, StoreMethod>> = {
  save: {
    point: StoreHoldPoint.HistorySave,
    keyOf: (args) => (args[0] as ExecutionHistoryRecord).executionId,
    inputOf: (args) => ({ status: (args[0] as ExecutionHistoryRecord).status }),
    outputOf: (result) => (result === undefined ? null : result),
  },
  appendFeedback: {
    point: StoreHoldPoint.HistoryAppendFeedback,
    keyOf: (args) => args[1] as string,
    inputOf: (args) => ({ score: (args[2] as ExecutionFeedbackEntry).score }),
    outputOf: (result) => result,
  },
};
