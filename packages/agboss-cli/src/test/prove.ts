import type { Class } from "@agboss/core";
import {
  loadApplicationClass,
  workflowProofs,
  type WorkflowFuzzRun,
  type WorkflowProofs,
  type WorkflowRecoveryRun,
} from "@agboss/core/internal";
import { CliError } from "../cli/errors.js";
import type { TestFailure } from "./vitest-json.js";

/**
 * `agboss test <workflow> --fuzz | --chaos` on a workflow no test covers (#1625): the application is loaded and
 * `fuzzWorkflowPaths` / `verifyCrashRecovery` run on the workflow itself, with no test runner. As in a test: the `test`
 * profile, in-memory defaults, HTTP blocked — and the project's `.env` not read, so a person's own keys and database
 * are not what `--chaos`, which runs the actions' own code, reaches. Runs in a process of its own (`prove-child.ts`).
 */

/** A workflow to prove: what its source says it is called and where it is. */
export interface ProofTarget {
  readonly name: string;
  readonly className: string;
  readonly file: string;
}

export interface ProofRequest {
  /** The application's module, an absolute path. */
  readonly application: string;
  readonly targets: readonly ProofTarget[];
  readonly fuzz: boolean;
  readonly chaos: boolean;
  readonly seed?: number | undefined;
}

/** What the proofs found: a summary per run, and one failure per run that could not be made. */
export interface Proved {
  readonly fuzz: readonly WorkflowFuzzRun[];
  readonly chaos: readonly WorkflowRecoveryRun[];
  readonly failures: readonly TestFailure[];
}

export const NOTHING_PROVED: Proved = { fuzz: [], chaos: [], failures: [] };

/** A run that ended in an error of its own (no violation): a failure, named as a test would be. */
function failureOf(target: ProofTarget, flag: string, error: unknown): TestFailure {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  return {
    file: target.file,
    test: `${target.name} --${flag}`,
    message: error instanceof Error ? error.message : String(error),
    ...(typeof code === "string" ? { code } : {}),
  };
}

/** The class of a workflow the source has; one the application does not run is a usage error. */
async function classOf(
  proofs: WorkflowProofs,
  application: Class,
  target: ProofTarget,
): Promise<Class> {
  const found = await proofs.workflowClassOf(application, target);
  if (found !== undefined) return found;
  throw new CliError(
    "usage",
    "test.target-not-found",
    `${target.name} is in the source but the application does not run it`,
    { hint: "agboss describe --json lists what the application has" },
  );
}

/** Loads the application and makes every proof asked for, in order. */
export async function prove(
  { application: file, targets, fuzz, chaos, seed }: ProofRequest,
  options: { readonly typescript?: boolean } = {},
): Promise<Proved> {
  const application = await loadApplicationClass(file, options);
  const proofs = await workflowProofs();
  const fuzzed: WorkflowFuzzRun[] = [];
  const recovered: WorkflowRecoveryRun[] = [];
  const failures: TestFailure[] = [];
  for (const target of targets) {
    const workflow = await classOf(proofs, application, target);
    const attempt = async (flag: string, run: () => Promise<void>): Promise<void> => {
      try {
        await run();
      } catch (error) {
        failures.push(failureOf(target, flag, error));
      }
    };
    if (fuzz)
      await attempt("fuzz", async () => {
        fuzzed.push(await proofs.fuzzWorkflow(application, workflow, seed));
      });
    if (chaos)
      await attempt("chaos", async () => {
        recovered.push(...(await proofs.verifyWorkflowRecovery(application, workflow, seed)));
      });
  }
  return { fuzz: fuzzed, chaos: recovered, failures };
}

const verdictOf = (violations: readonly { readonly code: string }[]): string =>
  violations.length === 0 ? "held" : violations.map((one) => one.code).join(", ");

/** What a person reads of the proofs: a line per run. */
export const linesOf = ({ fuzz, chaos, failures }: Proved): readonly string[] => [
  ...fuzz.map(
    (run) =>
      `fuzz ${run.workflow}: ${verdictOf(run.violations)} (seed ${String(run.seed)}, ${String(run.pathsRun)} paths, ${String(run.coveredEdges)} of ${String(run.edges)} edges)`,
  ),
  ...chaos.map(
    (run) =>
      `chaos ${run.workflow} from ${run.start}: ${verdictOf(run.violations)} (seed ${String(run.seed)})`,
  ),
  ...failures.map((one) => `${one.test}: ${one.message}`),
];
