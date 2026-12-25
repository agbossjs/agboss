/** What the undos and the stop on a tree's fence row answer: the same decision in every store, on what its one read found. */
export {
  assertTreeUndoByRoot,
  begunUndoOf,
  finishedUndoOf,
  isBegunUndo,
  refusesStop,
  stopRefusesWrite,
  undoMarksOf,
  type UndoFence,
} from "../infrastructure/execution-undo.js";
