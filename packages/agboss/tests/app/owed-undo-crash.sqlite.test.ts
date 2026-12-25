/** #1843 — the crash cases of an owed undo, two instances on one SQLite file. */
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { owedUndoCrashCases } from "./owed-undo-crash.cases.js";
import { SqliteOwedUndoApplication } from "./fixtures/owed-undo.workflow.js";

sqliteFilePerTest();
owedUndoCrashCases("SQLite", SqliteOwedUndoApplication);
