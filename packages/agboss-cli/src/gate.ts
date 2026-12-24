import { resolve } from "node:path";
import type { CommandContext, CommandHandler, CommandOutcome } from "./cli/context.js";
import { didYouMean } from "./cli/did-you-mean.js";
import { CliError, usageError } from "./cli/errors.js";
import { deferredItemWarning, deferredWarning, gateCheckAsData } from "./cli/gate-check-data.js";
import { gateCheck, gateFailure, printGateProblems } from "./cli/gate-check.js";
import { gateRun } from "./cli/gate-run.js";
import { gateRunAsData } from "./cli/gate-run-data.js";
import { switchProfilesOf } from "./cli/gate-model-switch-input.js";
import { notified } from "./cli/gate-notify.js";
import { summarized, summaryFlagsOf } from "./cli/gate-summary-write.js";
import {
  GATES_FILE,
  isTrigger,
  readGatesPolicy,
  TRIGGERS,
  type GatesPolicy,
  type Trigger,
} from "./cli/gates-policy.js";
import { prCheckoutOf } from "./cli/pr-checkout.js";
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
  asData: boolean,
): Promise<CommandOutcome> {
  const found = await (asData ? gateCheckAsData : gateCheck)(context, trigger, policy);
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
  const result = {
    ...base,
    checks: found.checks,
    ...(asData ? { deferred: found.deferred, deferredItems: found.deferredItems } : {}),
    problems: found.problems,
  };
  const warnings = [
    ...(found.warnings ?? []),
    ...found.deferred.map(deferredWarning),
    ...found.deferredItems.map(deferredItemWarning),
  ];
  if (found.problems.length === 0) {
    context.say(`ok: gate check ${trigger} — ${found.checks.join(", ")}`);
    return { result, warnings };
  }
  const stage = found.failedStage ?? "gate";
  return {
    result: { ...result, failedStage: stage },
    warnings,
    failure: gateFailure(found.problems.length, stage),
  };
}

/** `agboss gate run <trigger>`: needs the policy — the gate a project asks for is the one it declared. */
function run(
  context: CommandContext,
  trigger: Trigger,
  policy: GatesPolicy | undefined,
  asData: boolean,
  invoked: CommandContext,
): Promise<CommandOutcome> {
  summaryFlagsOf(invoked);
  if (policy === undefined)
    throw usageError(
      "gate run",
      "gate.no-policy",
      `${GATES_FILE} not found: gate run runs the stages it declares`,
    );
  // the model-switch gate's profiles, read before anything runs: a usage error costs nothing
  switchProfilesOf(context, trigger);
  // the summary is written once the outcome settled, from the invoking workspace: `context` is the pull request's under `--pr`
  return (asData ? gateRunAsData : gateRun)(context, trigger, policy)
    .then((outcome) => notified(context, trigger, policy, outcome, asData))
    .then((outcome) => summarized(invoked, trigger, outcome, asData));
}

/** `agboss gate check <trigger> | run <trigger>` (#1464): the project gate. */
export const handle: CommandHandler = (invoked) => {
  // `--pr <dir>` (#1467): the tree under review is the project this call reads, as data; nothing of it is loaded
  const pr = prCheckoutOf(invoked);
  const context: CommandContext =
    pr === undefined ? invoked : { ...invoked, io: { ...invoked.io, cwd: pr.dir } };
  const [sub, given] = context.positionals;
  const root = packageDirOf(context.io.cwd) ?? resolve(context.io.cwd);
  const policy = readGatesPolicy(root);
  const trigger = triggerOf(context, given, policy);
  const asData = pr !== undefined;
  return sub === "run"
    ? run(context, trigger, policy, asData, invoked)
    : check(context, trigger, policy, asData);
};
