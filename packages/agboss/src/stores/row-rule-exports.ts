/** The rules of rows that `@agboss/core/stores` hands to a store of one's own, beside `index.ts`. */

// #1868: how a step's rows are found whatever lease wrote them, and which of several decides
export { callOfStep, stepIdentityOf } from "../infrastructure/step-rows.js";
// what `recordOwedEffects` writes (#1850): the token compared and the reports merged, in the store's one atomic step; and what
// a later `save` keeps of them
export { owedRecordOf, reportsAfterSave } from "../infrastructure/execution-history-owed.js";
// the keyset of the held-tree listing (#1458): the cursor a store writes and reads back
export { heldCursorOf, heldCursorParsed } from "../infrastructure/execution-hold.js";
export { holdReasonOfWord, KNOWN_HOLD_WORDS } from "../infrastructure/execution-hold.js";
// whether a kept history row answers a search
export { matchesSearch } from "../infrastructure/execution-history-search.js";
// when a fenced effect's own work, not the store, used the time of its call up (#1878), and the words for it
export { SLOW_WORK_SHARE, SLOW_WORK_TEXT } from "../infrastructure/fenced-work-time.js";
