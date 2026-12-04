import { resolve } from "node:path";
import type { CommandContext, CommandHandler, CommandOutcome } from "./cli/context.js";
import { didYouMean } from "./cli/did-you-mean.js";
import { CliError, usageError } from "./cli/errors.js";
import { gateCheck, gateFailure, printGateProblems } from "./cli/gate-check.js";
import { gateRun } from "./cli/gate-run.js";
import {
  GATES_FILE,
  isTrigger,
  readGatesPolicy,
  TRIGGERS,
  type GatesPolicy,
  type Trigger,
} from "./cli/gates-policy.js";
import { packageDirOf } from "./cli/project-env.js";

/** The trigger the command line names: one of the four, and declared when the project has a policy. */
function triggerOf(
  context: CommandContext,
  given: string | undefined,
  policy: GatesPolicy | undefined,
): Trigger {
  const command = `gate ${context.positionals[0] ?? ""}`;
  if (given === undefined)
    throw usageError(command, "usage.missing-argument", `expected agboss ${command} <trigger>`);
  if (!isTrigger(given))
    throw usageError(
      command,
      "gate.unknown-trigger",
      `unknown trigger "${given}" — expected ${TRIGGERS.join(" | ")}.${didYouMean(given, TRIGGERS)}`,
    );
  if (policy?.gates !== undefined && policy.gates[given] === undefined)
    throw usageError(
      command,
      "gate.trigger-not-declared",
      `${GATES_FILE} declares no gate for ${given}`,
    );
  return given;
}

/** `agboss gate check <trigger>`: the static checks; a project with no `gates.yaml` is ungated. */
async function check(
  context: CommandContext,
  trigger: Trigger,
  policy: GatesPolicy | undefined,
): Promise<CommandOutcome> {
  const found = await gateCheck(context, trigger, policy);
  const base = { trigger, policy: policy === undefined ? null : GATES_FILE };
  if (found.kind === "unassembled") {
    found.problems.forEach((problem) => {
      context.say(`${problem.file} ${problem.code} ${problem.message}`);
    });
    return {
      result: { ...base, problems: found.problems },
      failure: new CliError(
        "language",
        "check.failed",
        `${String(found.problems.length)} problem(s) in ${found.file}`,
      ),
    };
  }
  printGateProblems(context, found.problems);
  const result = { ...base, checks: found.checks, problems: found.problems };
  if (found.problems.length === 0) {
    context.say(`ok: gate check ${trigger} — ${found.checks.join(", ")}`);
    return { result };
  }
  const stage = found.failedStage ?? "gate";
  return {
    result: { ...result, failedStage: stage },
    failure: gateFailure(found.problems.length, stage),
  };
}

/** `agboss gate run <trigger>`: needs the policy — the gate a project asks for is the one it declared. */
function run(
  context: CommandContext,
  trigger: Trigger,
  policy: GatesPolicy | undefined,
): Promise<CommandOutcome> {
  if (policy === undefined)
    throw usageError(
      "gate run",
      "gate.no-policy",
      `${GATES_FILE} not found: gate run runs the stages it declares`,
    );
  return gateRun(context, trigger, policy);
}

/** `agboss gate check <trigger> | run <trigger>` (#1464): the project gate. */
export const handle: CommandHandler = (context) => {
  const [sub, given] = context.positionals;
  const root = packageDirOf(context.io.cwd) ?? resolve(context.io.cwd);
  const policy = readGatesPolicy(root);
  const trigger = triggerOf(context, given, policy);
  return sub === "run" ? run(context, trigger, policy) : check(context, trigger, policy);
};
