import { hours, minutes } from "../units/index.js";
import type { RefusalWait } from "./wake-refusals.js";

/** How long refused work (#786) wakes no pool before it is tried again. */

/** Work this build may not do: only another build changes that, so one look a day is left for a mark that is wrong. */
export const REFUSED_BY_BUILD: RefusalWait = { first: hours(24), most: hours(24) };

/** Work that failed or is blocked: tried again soon, then less often, and never given up. */
export const REFUSED_BY_FAILURE: RefusalWait = { first: minutes(1), most: hours(1) };

/**
 * An erasure: a worker leaves one it could not finish alone for the first of these, so an earlier wake would find nothing to try. One
 * that met a record nobody can read is left alone for longer: its worker says for how long (`ErasureLeft.wait`).
 */
export const REFUSED_ERASURE: RefusalWait = { first: minutes(5), most: hours(1) };
