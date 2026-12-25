/** #1843 — the crash cases of an owed undo on the in-memory stores. */
import { owedUndoCrashCases } from "./owed-undo-crash.cases.js";
import { OwedUndoApplication } from "./fixtures/owed-undo.workflow.js";

owedUndoCrashCases("in memory", OwedUndoApplication);
