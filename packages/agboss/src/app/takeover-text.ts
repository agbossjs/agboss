import { SLOW_WORK_TEXT } from "../infrastructure/fenced-work-time.js";
import type { TakeoverStreak } from "./takeover-streak.js";

/** Where a process died: in steps that work, in undo actions, or while it read the tree. */
export interface TakeoverPlace {
  readonly kind: "step" | "undo" | "reading";
  /** The steps, or the undo actions, by their names in the graph. */
  readonly steps: readonly string[];
}

/** The steps in progress as a line names them: a few of them, a step may have hundreds of branches. */
const NAMED = 3;
const inPlace = ({ kind, steps }: TakeoverPlace): string => {
  const names = [...new Set(steps)];
  if (names.length === 0) return "before its first step";
  const more = names.length > NAMED ? ` and ${String(names.length - NAMED)} more` : "";
  return `in ${kind === "undo" ? "the undo " : ""}${names.slice(0, NAMED).join(", ")}${more}`;
};

const sparedText = (spared: number): string =>
  spared === 0 ? "" : `, ${String(spared)} of them while a store could not be reached`;

/** What an operator does about a work that is too slow for its store call: another process would be no faster. */
const slowText = (slow = 0): string =>
  slow === 0
    ? ""
    : `, ${String(slow)} of them because the work inside a fenced effect ${SLOW_WORK_TEXT} of its store call: do its slow calls before the effect, or raise the store's command timeout`;

/** What the log, the hold and its error say: names and numbers, never a value of the run. */
export const lostText = (
  executionId: string,
  { counted, spared, slow }: TakeoverStreak,
  place: TakeoverPlace,
): string => {
  const all = counted + spared;
  const lost = `execution ${executionId} lost its process ${String(all)} times`;
  // the holder before the first read died elsewhere
  if (place.kind === "reading") {
    const read = all === 2 ? "the last" : `the last ${String(all - 1)}`;
    return `${lost}, ${read} while its checkpoint or its payload was read${sparedText(spared)}`;
  }
  const without = `without finishing ${place.kind === "undo" ? "an" : "a"} ${place.kind} in between`;
  return `${lost} ${inPlace(place)}, ${without}${sparedText(spared)}${slowText(slow)}`;
};

/** The place of a death while the tree was read: no step is known then. */
export const READING = { kind: "reading", steps: [] } as const;
