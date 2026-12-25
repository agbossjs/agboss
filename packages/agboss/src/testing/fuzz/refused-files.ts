import { errorChainOf } from "../../core/error-causes.js";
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
  /** The agents that read files on it. */
  readonly agents: readonly string[];
}

/** Those of `readers` that a path which visited `nodes` gave a file, by name. */
export const readersOn = (readers: readonly FileReader[], nodes: readonly string[]): string[] =>
  readers
    .map((reader) => (reader.dtos.length > 0 ? reader.agent : ""))
    .filter((agent) => nodes.includes(agent));

/** The agent whose refusal of a file `error` is, or was caused by (a join's error holds its branch's); undefined for any other. */
export function refuserOf(error: unknown): string | undefined {
  for (const at of errorChainOf(error, { limit: Number.POSITIVE_INFINITY })) {
    const { code, agent } = at as { readonly code?: unknown; readonly agent?: unknown };
    if (code === "step.model-file-limit") return String(agent);
  }
  return undefined;
}

/**
 * Runs until no agent refuses its files: which agent reads one is known only when the run has taken its way. Each run
 * again has files for the agent that refused as well; one that refuses those too ends it. `errorOf` reads what a run failed with.
 */
export async function untilTaken<T>(
  run: (agents: readonly string[]) => Promise<T>,
  errorOf: (ended: T) => unknown,
): Promise<T> {
  const agents: string[] = [];
  for (;;) {
    const ended = await run([...agents]);
    const refuser = refuserOf(errorOf(ended));
    if (refuser === undefined || agents.includes(refuser)) return ended;
    agents.push(refuser);
  }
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
