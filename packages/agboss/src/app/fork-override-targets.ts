import { ForkError } from "../core/error-families/fork-errors.js";
import type { AssembledWorkflow } from "../workflow.js";
import type { BuiltApp } from "./create-app.js";
import type { ForkOverrides } from "./fork-types.js";

/** What the overrides of a fork (#1621) may name: the components its workflow and the children of it have. */

export const unknownTarget = (
  overrideKind: string,
  target: string,
): ForkError.UnknownOverrideTarget => new ForkError.UnknownOverrideTarget({ overrideKind, target });

/** The names of the model-backed components a workflow has: its agents, judges, routers, arbiters and guardrails. */
const modelNamesOf = ({ config, routers, arbiters, guardrails }: AssembledWorkflow): string[] => [
  ...Object.keys(config.agents),
  ...Object.keys(config.judges ?? {}),
  ...routers.map((one) => one.name),
  // Stryker disable next-line ArrayDeclaration: equivalent: ["Stryker was here"].map(one => one.name) yields [undefined], which never matches any string key in Object.keys
  ...(arbiters ?? []).map((one) => one.name),
  ...(
    guardrails?.guardrails ??
    // Stryker disable next-line ArrayDeclaration: "Stryker was here" has no kind === "model" so flatMap drops it
    []
  ).flatMap((one) => (one.kind === "model" ? [one.name] : [])),
];

/** The first prompt or model `overrides` gives that no workflow of the tree has, refused before anything runs. */
export function checkTargets(overrides: ForkOverrides, tree: readonly BuiltApp[]): void {
  const bundles = tree.map((one) => one.bundle);
  const groups: readonly (readonly [string, object | undefined, (name: string) => boolean])[] = [
    ["prompts", overrides.prompts, hasOneOf(bundles.flatMap((one) => Object.keys(one.prompts)))],
    ["models", overrides.models, hasOneOf(bundles.flatMap(modelNamesOf))],
  ];
  for (const [kind, given, isKnown] of groups) {
    const unknown = Object.keys(given ?? {}).find((name) => !isKnown(name));
    if (unknown !== undefined) throw unknownTarget(kind, unknown);
  }
}

const hasOneOf = (names: readonly string[]): ((name: string) => boolean) => {
  const known = new Set(names);
  return (name) => known.has(name);
};
