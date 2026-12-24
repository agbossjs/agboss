import { ModelFileLimit } from "../../files/model-files.js";
import type { FileReader, RefusedFile } from "./file-values.js";
import type { PathRunOutcome } from "./path-run.js";

/**
 * The cases of a file an agent refuses (#1625): a path that reached an agent which reads files, taken once more with a file
 * of a type it does not take, then with one over its size. The refusal is the expected outcome.
 */

/** The limits a file is made over, one case each. */
export const REFUSED_FILES: readonly RefusedFile[] = [
  ModelFileLimit.MediaType,
  ModelFileLimit.MaxFileSize,
];

/** A path to take again: the place it had, and the edges covered before it, which steered it. */
export interface TakenPath {
  readonly pathIndex: number;
  readonly covered: ReadonlySet<string>;
}

/** Whether a path that visited `nodes` gave a file to one of `readers`. */
export const isReadBy = (readers: readonly FileReader[], nodes: readonly string[]): boolean =>
  readers.some((reader) => reader.dtos.length > 0 && nodes.includes(reader.node.id));

/** Whether `error` is an agent's refusal of a file, or was caused by one (a join's error holds its branch's). */
export function isFileRefusal(error: unknown): boolean {
  const seen = new Set<unknown>();
  for (let at = error; at instanceof Error && !seen.has(at); at = at.cause) {
    if ((at as { readonly code?: unknown }).code === "step.model-file-limit") return true;
    seen.add(at);
  }
  return false;
}

/** What the violation of a refused file that was read says; undefined when none was. */
export function readRefusalOf(
  { readRefused }: Pick<PathRunOutcome, "readRefused">,
  refused: RefusedFile | undefined,
): string | undefined {
  const [agent] = readRefused;
  return refused === undefined || agent === undefined
    ? undefined
    : `the model of ${agent} was called with a file over the agent's ${refused}`;
}
