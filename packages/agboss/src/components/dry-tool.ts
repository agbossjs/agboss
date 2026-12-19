import { synthesizedOutput } from "../app/dry-run-dto.js";
import type { DryStep } from "../app/dry-run-step.js";
import { inComponent } from "../app/effect-guard.js";
import { schemaOf } from "../dto/schema.js";
import { isToolRefusal, takenGuideOf } from "../tools/index.js";
import { allowancesOf } from "./allowances.js";
import type { Class } from "./injection.js";
import type { ToolMeta } from "./metadata.js";

/** A tool call as a dry run (#1620) sees it: live outside one, answered by its tiers inside one. */
export const dryToolOf = (
  handler: {
    readonly execute: (input: never) => unknown;
    readonly simulate?: ((input: never) => unknown) | undefined;
  },
  meta: ToolMeta,
  input: unknown,
): DryStep => ({
  kind: "tool",
  name: meta.name,
  effect: meta.effect,
  ambient: allowancesOf(handler.constructor as Class).some((one) => one.kind === "ambient-effects"),
  input,
  simulate: simulateOf(handler),
  execute: (): unknown =>
    inComponent(meta.name, meta.effect, (): unknown => handler.execute(input as never)),
  check: (value) => {
    if (isToolRefusal(value)) return;
    schemaOf(meta.output).parse(takenGuideOf(value).value);
  },
  synthesize: () => synthesizedOutput(meta.output, meta.name),
});

/** The step's own `simulate`, called on the handler; none → `undefined`. */
const simulateOf = (handler: {
  readonly simulate?: ((input: never) => unknown) | undefined;
}): DryStep["simulate"] => {
  const { simulate } = handler;
  return simulate === undefined ? undefined : (given) => simulate.call(handler, given);
};
