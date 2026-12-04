import type { AssembledApplication } from "@agboss/core/internal";
import { approvalProblems, isApprovalGated } from "./check-approvals.js";
import { assemble, modelProblem, problemBlock, type CheckProblem } from "./check-problems.js";
import { cassetteProblems } from "./check-cassettes.js";
import { environmentProblems } from "./check-environment.js";
import { modelProblemsOf } from "./check-models.js";
import { assembleApplication, loadCliApplication } from "./cli-application.js";
import { flagOption, textOption, type CommandContext } from "./context.js";
import { gatesOf, runnerBoundaryWarningOf } from "../eval/project-policy.js";
import { rootOf } from "../eval/surfaces-cli.js";
import { CliError } from "./errors.js";
import { testPresenceProblems, testsRequired } from "./gate-tests.js";
import { GATES_FILE, type GatesPolicy, type Trigger } from "./gates-policy.js";

/**
 * The project gate's static checks, `agboss gate check <trigger>` (#1464, layer 3): what the
 * repository, git and the process say — `$0`, sub-second, offline by default, no test and no model
 * call. A check the gate learns in a later wave is one line in `GATE_CHECKS` and one line of the
 * policy it reads.
 */

/** What a gate check gets: the assembled application, the variables it reads, the policy. */
export interface GateCheckTarget {
  readonly context: CommandContext;
  /** The application's path as it was set: problems name it. */
  readonly file: string;
  readonly assembled: AssembledApplication;
  /** The application module, absolute: the source the checks that read the project start from. */
  readonly applicationFile: string;
  readonly env: NodeJS.ProcessEnv;
  /** `--models`: the checks connect, so the secrets of the `defineEnv` references must be set (#266). */
  readonly needsSecrets: boolean;
  readonly trigger: Trigger;
  /** The project's policy; undefined when it has no `gates.yaml` (it is ungated). */
  readonly policy: GatesPolicy | undefined;
}

/** The stage of `gate run` a failing check is reported as. */
export type GateStage = "gate" | "models";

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
  readonly isActive?: (target: GateCheckTarget) => boolean;
  readonly run: (target: GateCheckTarget) => Promise<readonly CheckProblem[]>;
}

/** Every check of the gate, in order. */
export const GATE_CHECKS: readonly GateCheck[] = [
  // the process's variables against what the application needs (#266, decision 43)
  { name: "environment", stage: "gate", run: environmentProblems },
  // the signers' registry, the approval ledger and every protected surface against its approval (#1466, #1467)
  { name: "approvals", stage: "gate", isActive: isApprovalGated, run: approvalProblems },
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
  { name: "tests", stage: "gate", declaredBy: testsRequired, run: testPresenceProblems },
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
      readonly problems: readonly CheckProblem[];
      /** The stage of the first check that found a problem. */
      readonly failedStage?: GateStage;
    };

/** Whether a check runs: its flag asks for it, or the policy declares it, or it is one of every `gate check`. */
function isSelected(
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

/** Loads the application (with the project's `.env`, which the gate reads) and runs the checks. */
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
    context,
    file,
    assembled: assembly.assembled,
    applicationFile: loaded.path.file,
    env: context.io.env,
    needsSecrets: flagOption(context.values, "models"),
    trigger,
    policy,
  };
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
    problems,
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
