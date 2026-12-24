import { applicationPathOf } from "../cli/application-path.js";
import type { CommandContext } from "../cli/context.js";
import type { ComponentTarget } from "../targets/component-targets.js";
import type { TestOptions } from "./options.js";
import { NOTHING_PROVED, type Proved, type ProofRequest } from "./prove.js";
import { runProofs } from "./run-proofs.js";
import { missingOf, type Asked, type Summaries } from "./summaries.js";
import type { ResolvedTargets } from "./targets.js";

/**
 * Which workflows `--fuzz` and `--chaos` prove with no test (#1625): those no test covers, and — when the tests that ran
 * made no such proof — the named ones they cover, or every workflow of the application when none was named. Green tests that
 * never call the fuzzer are no proof of anything `--fuzz` asked for.
 */

/** One process of proofs: the workflows, and which proofs of each. */
export type ProofJob = Pick<ProofRequest, "targets" | "fuzz" | "chaos">;

/** What names a workflow to the process of its proofs. */
type Named = Pick<ComponentTarget, "name" | "className" | "file">;

const targetsOf = (components: readonly Named[]): readonly Named[] =>
  components.map(({ name, className, file }) => ({ name, className, file }));

/** The jobs left to do once the tests ran and wrote `suites`. */
export function proofJobsOf(
  asked: Asked,
  {
    filters,
    untested,
    tested,
  }: Pick<ResolvedTargets, "filters"> & Record<"untested" | "tested", readonly Named[]>,
  suites: Summaries,
): readonly ProofJob[] {
  const jobs: ProofJob[] = [];
  if (untested.length > 0)
    jobs.push({ targets: targetsOf(untested), fuzz: asked.fuzz, chaos: asked.chaos });
  const missing = missingOf(asked, suites);
  if (!missing.fuzz && !missing.chaos) return jobs;
  // no target at all: the whole project was asked for
  if (filters.length === 0 && untested.length === 0) jobs.push({ targets: "every", ...missing });
  else if (tested.length > 0) jobs.push({ targets: targetsOf(tested), ...missing });
  return jobs;
}

/** What a person and an agent are told of a run that was not a simulation of the actions. */
export const UNMOCKED =
  "--chaos with no test runs the actions' own code, unmocked, in a sealed process: in-memory stores, no network, no other process, files written in a temporary folder only";

export interface ProofPlace {
  readonly root: string;
  readonly env: NodeJS.ProcessEnv;
  readonly forward: (text: string) => void;
}

/** Runs the jobs in order, in what is left of the time; `undefined` when it ran out. */
export async function runJobs(
  context: CommandContext,
  { root, env, forward }: ProofPlace,
  jobs: readonly ProofJob[],
  { seed, timeout }: TestOptions,
  started: number,
): Promise<Proved | undefined> {
  let all = NOTHING_PROVED;
  if (jobs.some((job) => job.chaos)) forward(`${UNMOCKED}\n`);
  for (const job of jobs) {
    const timeoutMs =
      timeout === undefined ? undefined : Math.max(1, timeout - (performance.now() - started));
    const proved = await runProofs(
      { application: applicationPathOf(context).file, ...job, seed },
      { cwd: root, env, forward, timeoutMs },
    );
    if (proved === undefined) return undefined;
    all = {
      fuzz: [...all.fuzz, ...proved.fuzz],
      chaos: [...all.chaos, ...proved.chaos],
      failures: [...all.failures, ...proved.failures],
    };
  }
  return all;
}
