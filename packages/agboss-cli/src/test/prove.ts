import type { Class } from "@agboss/core";
import {
  loadApplicationClass,
  workflowProofs,
  type WorkflowFuzzRun,
  type WorkflowProofs,
  type WorkflowRecoveryRun,
} from "@agboss/core/internal";
import { CliError } from "../cli/errors.js";
import { failuresOf } from "./proof-failures.js";
import type { SealedError } from "./sealed-error.js";
import type { ProvedNames } from "./summaries.js";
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
  /** The profiles the proofs run on; `test` when undefined. */
  readonly profile?: string | undefined;
  /** The workflows a suite of the project made the proof of, by name: not made again. */
  readonly proved?: ProvedNames | undefined;
}

/** What the proofs found: a summary per run, and one failure per run that could not be made. */
export interface Proved {
  readonly fuzz: readonly WorkflowFuzzRun[];
  readonly chaos: readonly WorkflowRecoveryRun[];
  readonly failures: readonly TestFailure[];
}

/** What `prove` is given besides the request: the attempts the seal records, and whether TypeScript is compiled here. */
export interface ProveOptions {
  readonly attempts?: SealedError[];
  readonly typescript?: boolean;
}

export const NOTHING_PROVED: Proved = { fuzz: [], chaos: [], failures: [] };

/** The class of a workflow the source has; one the application does not run is a usage error. */
async function classOf(
  proofs: WorkflowProofs,
  application: Class,
  target: ProofTarget,
  profile: string | undefined,
): Promise<Class> {
  const found = await proofs.workflowClassOf(application, target, profile);
  if (found !== undefined) return found;
  throw new CliError(
    "usage",
    "test.target-not-found",
    `${target.name} is in the source but the application does not run it`,
    { hint: "agboss describe --json lists what the application has" },
  );
}

/** A workflow to prove: how it is told, its class, and the name it runs under (the source may compute one). */
interface Chosen {
  readonly target: ProofTarget;
  readonly type: Class;
  readonly name: string;
}

/** The workflows to prove. */
async function chosenOf(
  proofs: WorkflowProofs,
  application: Class,
  { application: file, targets, profile }: ProofRequest,
): Promise<readonly Chosen[]> {
  const running = await proofs.workflowsOf(application, profile);
  if (targets === "every")
    return running.map(({ name, type }) => ({
      target: { name, className: type.name, file },
      type,
      name,
    }));
  const chosen: Chosen[] = [];
  for (const target of targets) {
    const type = await classOf(proofs, application, target, profile);
    const name = running.find((one) => one.type === type)?.name ?? target.name;
    chosen.push({ target, type, name });
  }
  return chosen;
}

/** Loads the application and makes every proof asked for that no suite made, in order. */
export async function prove(
  request: ProofRequest,
  { attempts = [], typescript }: ProveOptions = {},
): Promise<Proved> {
  const { fuzz, chaos, seed, profile, proved = { fuzz: [], chaos: [] } } = request;
  const application = await loadApplicationClass(
    request.application,
    typescript === undefined ? {} : { typescript },
  );
  const proofs = await workflowProofs();
  const fuzzed: WorkflowFuzzRun[] = [];
  const recovered: WorkflowRecoveryRun[] = [];
  const failures: TestFailure[] = [];
  for (const { target, type, name } of await chosenOf(proofs, application, request)) {
    const attempt = async (flag: string, run: () => Promise<void>): Promise<void> => {
      const ended = await run().then(
        () => undefined,
        (error: unknown) => ({ error }),
      );
      // what this run, or the loading before the first one, tried to reach; code that swallows the refusal too
      // (the work it left behind gets a turn to make its own)
      await new Promise((resolve) => setImmediate(resolve));
      failures.push(...failuresOf(target, flag, attempts, ended));
    };
    if (fuzz && !proved.fuzz.includes(name))
      await attempt("fuzz", async () => {
        fuzzed.push(await proofs.fuzzWorkflow(application, type, seed, profile));
      });
    if (chaos && !proved.chaos.includes(name))
      await attempt("chaos", async () => {
        recovered.push(...(await proofs.verifyWorkflowRecovery(application, type, seed, profile)));
      });
  }
  return { fuzz: fuzzed, chaos: recovered, failures };
}

const verdictOf = (violations: readonly { readonly code: string }[]): string =>
  violations.length === 0 ? "held" : violations.map((one) => one.code).join(", ");

/** What a person reads of the proofs: what could not be made first, as it is what a violation may come from, then a line per run. */
export const linesOf = ({ fuzz, chaos, failures }: Proved): readonly string[] => [
  ...failures.map((one) => `${one.test}: ${one.message}`),
  ...fuzz.map(
    (run) =>
      `fuzz ${run.workflow}: ${verdictOf(run.violations)} (seed ${String(run.seed)}, ${String(run.pathsRun)} paths, ${String(run.coveredEdges)} of ${String(run.edges)} edges)`,
  ),
  ...chaos.map(
    (run) =>
      `chaos ${run.workflow} from ${run.start}: ${run.nothingToVerify === true ? "nothing to verify, this start reached no Idempotency seam" : verdictOf(run.violations)} (seed ${String(run.seed)})`,
  ),
];
