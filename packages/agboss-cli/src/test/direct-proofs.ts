import { applicationPathOf } from "../cli/application-path.js";
import type { CommandContext } from "../cli/context.js";
import type { ComponentTarget } from "../targets/component-targets.js";
import type { TestOptions } from "./options.js";
import { NOTHING_PROVED, type Proved, type ProofRequest } from "./prove.js";
import { runProofs } from "./run-proofs.js";
import { provedNamesOf, type Asked, type Summaries } from "./summaries.js";
import type { ResolvedTargets } from "./targets.js";

/**
 * Which workflows `--fuzz` and `--chaos` prove with no test (#1625): of the named ones, or of every workflow the
 * application runs when none was named, those no suite that ran made the proof of. Green tests that never call the fuzzer
 * are no proof of anything `--fuzz` asked for, nor is a suite that fuzzes another workflow.
 */

/** The process of proofs: the workflows, which proofs of each, and what the suites proved of them already. */
export type ProofJob = Pick<ProofRequest, "targets" | "fuzz" | "chaos" | "proved">;

/** What names a workflow to the process of its proofs. */
type Named = Pick<ComponentTarget, "name" | "className" | "file">;

/** What is left to prove once the tests ran and wrote `suites`: a suite answers for the workflows it names, no other. */
export function proofJobOf(
  { fuzz, chaos, profile }: Asked & Pick<ProofRequest, "profile">,
  {
    filters,
    untested,
    tested,
  }: Pick<ResolvedTargets, "filters"> & Record<"untested" | "tested", readonly Named[]>,
  suites: Summaries,
): ProofJob | undefined {
  // a suite may choose its own profile: its proof is none of the profile named here
  const proved = provedNamesOf(profile === undefined ? suites : NOTHING_PROVED);
  if (!fuzz && !chaos) return undefined;
  // no target at all: the whole project was asked for, and only the application knows its workflows
  if (filters.length === 0 && untested.length === 0)
    return { targets: "every", fuzz, chaos, proved };
  const targets = [...untested, ...tested].map(({ name, className, file }) => ({
    name,
    className,
    file,
  }));
  const left = {
    fuzz: fuzz && targets.some((one) => !proved.fuzz.includes(one.name)),
    chaos: chaos && targets.some((one) => !proved.chaos.includes(one.name)),
  };
  return left.fuzz || left.chaos ? { targets, ...left, proved } : undefined;
}

/** What a person and an agent are told of a run that was not a simulation of the actions. */
export const UNMOCKED =
  "--chaos with no test runs the actions' own code, unmocked, in a sealed process: in-memory stores, no network, no other process, files written in a temporary folder only";

export interface ProofPlace {
  readonly root: string;
  readonly env: NodeJS.ProcessEnv;
  readonly forward: (text: string) => void;
}

/** Makes the proofs of `job` in what is left of the time; `undefined` when it ran out. */
export async function runJob(
  context: CommandContext,
  { root, env, forward }: ProofPlace,
  job: ProofJob | undefined,
  { seed, timeout, profile }: TestOptions,
  started: number,
): Promise<Proved | undefined> {
  if (job === undefined) return NOTHING_PROVED;
  if (job.chaos) forward(`${UNMOCKED}\n`);
  const timeoutMs =
    timeout === undefined ? undefined : Math.max(1, timeout - (performance.now() - started));
  return runProofs(
    { application: applicationPathOf(context).file, ...job, seed, profile },
    { cwd: root, env, forward, timeoutMs },
  );
}
