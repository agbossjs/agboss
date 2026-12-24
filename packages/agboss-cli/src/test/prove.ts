import type { Class } from "@agboss/core";
import {
  loadApplicationClass,
  workflowProofs,
  type WorkflowFuzzRun,
  type WorkflowProofs,
  type WorkflowRecoveryRun,
} from "@agboss/core/internal";
import { CliError } from "../cli/errors.js";
import type { SealedError } from "./seal.js";
import type { TestFailure } from "./vitest-json.js";

/**
 * `agboss test <workflow> --fuzz | --chaos` on a workflow no test covers (#1625): the application is loaded and
 * `fuzzWorkflowPaths` / `verifyCrashRecovery` run on the workflow itself, with no test runner: on the `test` profile, the
 * models scripted, every store the application lists replaced by the in-memory one before anything is constructed. `--chaos`
 * runs the actions' own code, so it all happens in a sealed process of its own (`prove-child.ts`, `seal.ts`): what the code
 * tried to reach outside is a failure of the run, never a run that "held".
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
  /** The workflows to prove; `every` one the application runs. */
  readonly targets: readonly ProofTarget[] | "every";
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

/** The attempts recorded so far, each once, taken out of the record. */
function takenFrom(attempts: SealedError[]): readonly SealedError[] {
  const taken = attempts.splice(0);
  return taken.filter(
    (one, at) => taken.findIndex((other) => other.attempt === one.attempt) === at,
  );
}

/** Why there are no proofs, as the command reports it: the attempts to reach out come before the error they led to. */
export function refusalOf(
  { kind, code, message, advice }: CliError,
  attempts: SealedError[],
): Pick<CliError, "kind" | "code" | "message" | "advice"> {
  const reached = takenFrom(attempts).map((refusal) => refusal.message);
  if (reached.length === 0) return { kind, code, message, advice };
  const led = reached.some((one) => message.includes(one)) ? [] : [message];
  return {
    kind: "gate",
    code: "proof.sealed",
    message: [...reached, ...led].join("; "),
    advice: {
      hint: "connect in onStart or on the first call, not while the module loads; or write a test of the workflow",
    },
  };
}

/** What `prove` is given besides the request: the attempts the seal records, and whether TypeScript is compiled here. */
export interface ProveOptions {
  readonly attempts?: SealedError[];
  readonly typescript?: boolean;
}

export const NOTHING_PROVED: Proved = { fuzz: [], chaos: [], failures: [] };

/** What the code of a proof lacks when a variable of its environment is not set: the shell's never reach it. */
const NO_SHELL =
  "a proof with no test does not see the shell's variables: set this one with configureEnv in the project's test profile";

/** A run that ended in an error of its own (no violation): a failure, named as a test would be. */
function failureOf(target: ProofTarget, flag: string, error: unknown): TestFailure {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  const message = error instanceof Error ? error.message : String(error);
  return {
    file: target.file,
    test: `${target.name} --${flag}`,
    message: code === "config.environment" ? `${message} — ${NO_SHELL}` : message,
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

/** The workflows to prove, each with its class. */
async function chosenOf(
  proofs: WorkflowProofs,
  application: Class,
  { application: file, targets }: ProofRequest,
): Promise<readonly (readonly [ProofTarget, Class])[]> {
  if (targets === "every")
    return (await proofs.workflowsOf(application)).map(({ name, type }) => [
      { name, className: type.name, file },
      type,
    ]);
  const chosen: (readonly [ProofTarget, Class])[] = [];
  for (const target of targets) chosen.push([target, await classOf(proofs, application, target)]);
  return chosen;
}

/** Loads the application and makes every proof asked for, in order. */
export async function prove(
  request: ProofRequest,
  { attempts = [], typescript }: ProveOptions = {},
): Promise<Proved> {
  const { fuzz, chaos, seed } = request;
  const application = await loadApplicationClass(
    request.application,
    typescript === undefined ? {} : { typescript },
  );
  const proofs = await workflowProofs();
  const fuzzed: WorkflowFuzzRun[] = [];
  const recovered: WorkflowRecoveryRun[] = [];
  const failures: TestFailure[] = [];
  for (const [target, workflow] of await chosenOf(proofs, application, request)) {
    const attempt = async (flag: string, run: () => Promise<void>): Promise<void> => {
      try {
        await run();
      } catch (error) {
        failures.push(failureOf(target, flag, error));
      }
      // what this run, or the loading before the first one, tried to reach; code that swallows the refusal too
      // (the work it left behind gets a turn to make its own)
      await new Promise((resolve) => setImmediate(resolve));
      failures.push(...takenFrom(attempts).map((refusal) => failureOf(target, flag, refusal)));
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
