import process from "node:process";

/**
 * Tells the process that a sweep erased rows an earlier erasure had left (its report said `completed` too early): how many and
 * of which table, nothing of whose they were. Each time some were found; none: nothing is said. A store has no log of its own.
 */
export function erasureFinished(count: number, of: "rows" | "streams", table: string): void {
  if (count === 0) return;
  process.emitWarning(
    `${String(count)} ${of} of ${table} belonged to erased trees and were erased now: an instance of an older version ran their erasure and its report came too early`,
    { code: "AGBOSS_ERASURE_FINISHED" },
  );
}
