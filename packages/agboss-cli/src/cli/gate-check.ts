import type { AssembledApplication } from "@agboss/core/internal";
import { approvalDataProblems, approvalProblems, isApprovalGated } from "./check-approvals.js";
import type { DeferredItem } from "./check-approvals-source.js";
import { assemble, modelProblem, problemBlock, type CheckProblem } from "./check-problems.js";
import { cassetteProblems } from "./check-cassettes.js";
import { environmentProblems } from "./check-environment.js";
import { MODEL_PINS_CHECK, pinWarningsOf } from "./check-model-pins.js";
import { modelProblemsOf } from "./check-models.js";
import { applicationPathOf } from "./application-path.js";
import { assembleApplication, loadCliApplication } from "./cli-application.js";
import { flagOption, textOption, type CommandContext } from "./context.js";
import { gatesOf, runnerBoundaryWarningOf } from "../eval/project-policy.js";
import { rootOf } from "../eval/surfaces-cli.js";
import { CliError } from "./errors.js";
import { asksEval } from "./gate-eval-plan.js";
import { coverageProblems, noBlindNodesRequired } from "./check-coverage.js";
import { evalCacheTrackedProblems, hasTrackedEvalCache } from "./check-eval-cache.js";
import { compactionScheduleWarningOf } from "./check-retention.js";
import { PERIOD_BUDGET_CHECK } from "./check-period-budget.js";
import { testPresenceProblems, testsRequired } from "./gate-tests.js";
import { GATES_FILE, type GatesPolicy, type Trigger } from "./gates-policy.js";

/**
 * The project gate's static checks, `agboss gate check <trigger>` (#1464, layer 3): what the
 * repository, git and the process say — `$0`, sub-second, offline by default, no test and no model
 * call. A check the gate learns in a later wave is one line in `GATE_CHECKS` and one line of the
 * policy it reads.
 */

/**
 * What a gate check that loads no code gets: the variables it reads, the policy, the application's path (a
 * name to read from, never to import). It is all `gate check --pr` has (#1467).
 */
export interface GateDataTarget {
  readonly context: CommandContext;
  /** The application's path as it was set: problems name it. */
  readonly file: string;
  /** The application module, absolute: the source the checks that read the project start from. */
  readonly applicationFile: string;
  readonly env: NodeJS.ProcessEnv;
  /** `--models`: the checks connect, so the secrets of the `defineEnv` references must be set (#266). */
  readonly needsSecrets: boolean;
  readonly trigger: Trigger;
  /** The project's policy; undefined when it has no `gates.yaml` (it is ungated). */
  readonly policy: GatesPolicy | undefined;
  /** What `--pr` did not check because the code is outside the declarative subset: the data checks add to it (Decision 125). */
  readonly deferrals: DeferredItem[];
}

/** What a gate check that loads the application gets: the assembled application besides. */
export interface GateCheckTarget extends GateDataTarget {
  readonly assembled: AssembledApplication;
}

/** The stage of `gate run` a failing check is reported as. */
export type GateStage = "gate" | "models" | "supply-chain";

/** A named check of the gate. */
export interface GateCheck {
  readonly name: string;
  readonly stage: GateStage;
  /**
   * Set = the flag asks for the check explicitly (`--models` needs the network; `--cassettes` is a one-off
   * local run); with no `declaredBy` it runs only with the flag. Unset = runs on every `gate check`.
   */
  readonly flag?: string;
  /**
   * Set = runs where the project's policy declares it — or where its flag is given: a project that declared
   * none is told nothing (AC2).
   */
  readonly declaredBy?: (policy: GatesPolicy, trigger: Trigger) => boolean;
  /** Set = what the repository and the process say decides whether it applies; one that does not is not run, and not named. */
  readonly isActive?: (target: GateDataTarget) => boolean;
  readonly run: (target: GateCheckTarget) => Promise<readonly CheckProblem[]>;
  /**
   * The part of the check that reads the tree as data and loads none of its code: what `--pr` runs. A check
   * with none (it assembles or loads the application) is not run under `--pr`; it is named in `deferred`, to
   * run in the pull request's own checkout after the trust checks.
   */
  readonly runAsData?: (target: GateDataTarget) => Promise<readonly CheckProblem[]>;
  /** Set = what `runAsData` leaves undone (the part that needs the code), named in `deferred`. */
  readonly leaves?: string;
}

/** Every check of the gate, in order. */
export const GATE_CHECKS: readonly GateCheck[] = [
  // the process's variables against what the application needs (#266, decision 43)
  { name: "environment", stage: "gate", run: environmentProblems },
  // the signers' registry, the approval ledger and every protected surface against its approval (#1466, #1467)
  {
    name: "approvals",
    stage: "gate",
    isActive: isApprovalGated,
    run: approvalProblems,
    runAsData: approvalDataProblems,
    leaves: "approvals: the surfaces of cases, suites and judges (hashing them loads the suites)",
  },
  // the VCR cassettes against the components (#395 PR 4): no test is run, no key needed; a project
  // declares them with `cassettes:` — the cassettes of a repository of several applications belong to one —
  // or asks for one local run with `--cassettes`
  {
    name: "cassettes",
    stage: "gate",
    flag: "cassettes",
    declaredBy: (policy) => policy.cassettes !== undefined,
    run: cassetteProblems,
  },
  // every in-project component has a test that asserts something (#997): a project turns it on
  // with `tests: { required: true }`, or a trigger with `tests: required`; nothing is run
  {
    name: "tests",
    stage: "gate",
    declaredBy: testsRequired,
    run: testPresenceProblems,
    runAsData: testPresenceProblems,
  },
  // every node verified by an approved case that ran it live with a check on it (#867): `eval: { noBlindNodes: true }`;
  // it loads the application, so `--pr` defers it
  {
    name: "coverage",
    stage: "gate",
    declaredBy: noBlindNodesRequired,
    // in `gate run` a trigger with an eval stage is checked at the end of that stage, over the run's fresh reports
    isActive: (target) =>
      target.context.positionals[0] !== "run" ||
      target.policy === undefined ||
      !asksEval(target.policy, target.trigger),
    run: coverageProblems,
  },
  // the derived eval cache is never in the repository (#863, decisions 26 and 40): named where git tracks a file of it;
  // it reads git's list as data, so `--pr` runs it
  {
    name: "eval-cache",
    stage: "gate",
    isActive: hasTrackedEvalCache,
    run: evalCacheTrackedProblems,
    runAsData: evalCacheTrackedProblems,
  },
  // a limit per period is summed from a ledger every run writes to (#726): `spendStore` names it
  PERIOD_BUDGET_CHECK,
  // a model named by an alias on a trigger that ships a build (#1461, decision 67)
  MODEL_PINS_CHECK,
  {
    // opt-in: it asks the providers what they serve, over the network (decision 74)
    name: "models",
    stage: "models",
    flag: "models",
    run: async ({ file, assembled, env }) =>
      (await modelProblemsOf(assembled, env)).map((problem) => modelProblem(file, problem)),
  },
];

/** What the gate's checks found. */
export type GateCheckOutcome =
  /** The application did not assemble: the language's verdict, not the gate's. */
  | {
      readonly kind: "unassembled";
      readonly file: string;
      readonly problems: readonly CheckProblem[];
    }
  | {
      readonly kind: "checked";
      readonly file: string;
      readonly checks: readonly string[];
      /** Under `--pr`: the checks, and the parts of one, that load the application and so were not run here. */
      readonly deferred: readonly string[];
      /** Under `--pr`: the items whose code is outside the declarative subset, left to the protected gate (Decision 125). */
      readonly deferredItems: readonly DeferredItem[];
      readonly problems: readonly CheckProblem[];
      readonly warnings?: readonly string[];
      /** The stage of the first check that found a problem. */
      readonly failedStage?: GateStage;
    };

/** Whether a check runs: its flag asks for it, or the policy declares it, or it is one of every `gate check`. */
export function isSelected(
  check: GateCheck,
  context: CommandContext,
  policy: GatesPolicy | undefined,
  trigger: Trigger,
): boolean {
  if (check.flag !== undefined && flagOption(context.values, check.flag)) return true;
  if (check.declaredBy !== undefined)
    return policy !== undefined && check.declaredBy(policy, trigger);
  return check.flag === undefined;
}

/** The project the data checks read, without loading any module of it. */
export function dataTargetOf(
  context: CommandContext,
  trigger: Trigger,
  policy: GatesPolicy | undefined,
): GateDataTarget {
  const path = applicationPathOf(context);
  return {
    context,
    file: path.shown,
    applicationFile: path.file,
    env: context.io.env,
    needsSecrets: false,
    trigger,
    policy,
    deferrals: [],
  };
}

/** Loads the application (with the project's `.env`, which the gate reads) and runs the checks; under `--pr` it loads nothing. */
export async function gateCheck(
  context: CommandContext,
  trigger: Trigger,
  policy: GatesPolicy | undefined,
): Promise<GateCheckOutcome> {
  const loaded = await loadCliApplication(context);
  const file = loaded.path.shown;
  const assembly = await assemble(file, () =>
    assembleApplication(context, loaded, textOption(context.values, "profile")),
  );
  if (assembly.kind === "failed") return { kind: "unassembled", file, problems: assembly.problems };
  const root = rootOf(context, loaded.path.file);
  const boundary = runnerBoundaryWarningOf(root, gatesOf(root));
  if (boundary !== undefined) context.say(`warning: ${boundary}`);
  const target: GateCheckTarget = {
    ...dataTargetOf(context, trigger, policy),
    file,
    applicationFile: loaded.path.file,
    assembled: assembly.assembled,
    needsSecrets: flagOption(context.values, "models"),
  };
  const compaction = compactionScheduleWarningOf(assembly.assembled, policy);
  const warnings = [...(compaction === undefined ? [] : [compaction]), ...pinWarningsOf(target)];
  for (const one of warnings) context.say(`warning: ${one}`);
  const selected = GATE_CHECKS.filter(
    (check) => isSelected(check, context, policy, trigger) && (check.isActive?.(target) ?? true),
  );
  const problems: CheckProblem[] = [];
  let failedStage: GateStage | undefined;
  for (const check of selected) {
    const found = await check.run(target);
    if (found.length > 0 && failedStage === undefined) failedStage = check.stage;
    problems.push(...found);
  }
  return {
    kind: "checked",
    file,
    checks: selected.map((check) => check.name),
    deferred: [],
    deferredItems: [],
    problems,
    ...(warnings.length === 0 ? {} : { warnings }),
    ...(failedStage === undefined ? {} : { failedStage }),
  };
}

/** Prints what the gate found, one block per problem. */
export function printGateProblems(
  context: CommandContext,
  problems: readonly CheckProblem[],
): void {
  problems.forEach((problem) => {
    context.say(problemBlock(problem));
  });
}

/** The gate's failure (exit 7) for `count` problems. */
export const gateFailure = (count: number, stage: GateStage): CliError =>
  new CliError(
    "gate",
    "gate.failed",
    `${String(count)} problem(s) in the project gate (${stage}) — see ${GATES_FILE} and agboss explain <code>`,
  );
