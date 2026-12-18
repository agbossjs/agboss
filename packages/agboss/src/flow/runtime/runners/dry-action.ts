import { currentDryRunScope } from "../../../app/dry-run-scope.js";
import { synthesizedOutput } from "../../../app/dry-run-dto.js";
import type { DryStep } from "../../../app/dry-run-step.js";
import { inComponent } from "../../../app/effect-guard.js";
import { allowancesOf } from "../../../components/allowances.js";
import type { OutputShape } from "../../dto-wrappers.js";
import type { RuntimeNode } from "../graph-model.js";
import { ComponentKind } from "../records.js";
import type { ActionInstance } from "./action.js";

/** An action as a dry run (#1620) sees it: live outside one, answered by its tiers inside one. */
export function dryActionOf(
  node: RuntimeNode,
  name: string,
  instance: ActionInstance,
  input: Readonly<Record<string, unknown>>,
  output: OutputShape | undefined,
  check: (value: unknown) => void,
): DryStep {
  const { declaration } = node;
  const effect = declaration.kind === ComponentKind.Action ? declaration.options.effect : undefined;
  return {
    kind: "action",
    name,
    effect,
    ambient: allowancesOf(node.component).some((one) => one.kind === "ambient-effects"),
    input,
    mocks: currentDryRunScope()?.options.mocks.actions,
    simulate: instance.simulate === undefined ? undefined : (given) => instance.simulate?.(given),
    execute: () => inComponent(name, effect, () => instance.execute(input)),
    check,
    synthesize: () => (output === undefined ? undefined : synthesizedOutput(output, name)),
  };
}
