import type { HoldPolicy } from "../application/hold-policy.js";
import { resolvedAskMissingInput } from "../application/hold-policy-ask.js";
import type { PromptLoader } from "../components/prompt-render.js";
import type { Class } from "../components/injection.js";
import { withChildWorkflows } from "../flow/analyse/child-workflow.js";
import { declarationOf } from "../flow/decorators/declaration.js";
import type { RuleViolation } from "../graph/rule-error.js";
import type { ModelResolver } from "../models/model-resolver.js";
import { ComponentKind } from "../flow/runtime/records.js";
import {
  assembledOf,
  interpretedOf,
  interpreterViolationsOf,
  type AssembledReplyInterpreter,
} from "./discovery.js";
import { HoldMissingInputTask } from "./hold-targets.js";
import { findPauseTarget, type FoundPauseTarget } from "./pause-targets.js";

/**
 * The `channelInterpreter` of the hold policy's ask: the built-in task names none, so each workflow of the tree reads
 * the replies to its own ask with the one its policy names — under the rules of every pause target's interpreter.
 */

/** The ask's target with a workflow's interpreter on it, and the workflow whose pauses it reads. */
interface AskTarget {
  readonly workflow: string;
  readonly found: FoundPauseTarget;
}

function askTargetsOf(workflow: Class, application: HoldPolicy | undefined): readonly AskTarget[] {
  const task = findPauseTarget(HoldMissingInputTask);
  if (task === undefined) return [];
  return withChildWorkflows([workflow]).flatMap((cls) => {
    const declaration = declarationOf(cls);
    if (declaration?.kind !== ComponentKind.Workflow) return [];
    const { name, holdPolicy } = declaration.options;
    const ask = resolvedAskMissingInput(application, holdPolicy);
    if (
      !ask.enabled ||
      // Stryker disable next-line ConditionalExpression: interpreterViolationsOf ignores options.channelInterpreter === undefined
      ask.channelInterpreter === undefined
    )
      return [];
    const options = { ...task.options, channelInterpreter: ask.channelInterpreter };
    return [{ workflow: name, found: { ...task, options } }];
  });
}

/** What is wrong with the interpreters the asks of the workflow's tree name. */
export const askInterpreterViolations = (
  workflow: Class,
  application: HoldPolicy | undefined,
): RuleViolation[] =>
  interpreterViolationsOf(askTargetsOf(workflow, application).map(({ found }) => found));

/** The interpreters of the asks of the workflow's tree, each for its workflow's pauses only. */
export async function askInterpretersOf(
  workflow: Class,
  application: HoldPolicy | undefined,
  loader: PromptLoader,
  resolver?: ModelResolver,
): Promise<readonly AssembledReplyInterpreter[]> {
  const targets = askTargetsOf(workflow, application).flatMap(({ workflow: name, found }) =>
    interpretedOf([found]).map((target) => ({ name, target })),
  );
  return Promise.all(
    targets.map(async ({ name, target }) => ({
      ...(await assembledOf(target, loader, resolver)),
      workflow: name,
    })),
  );
}
