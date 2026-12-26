import {
  defaultImageOf,
  DeployTarget,
  type DeployFacts,
  type DeployRequest,
} from "@agboss/core/internal";
import { seconds, type Milliseconds } from "@agboss/core/units";
import { flagOption, requiredText, textOption, type CommandContext } from "./context.js";
import { usageError } from "./errors.js";

/** The options of `agboss deploy generate | check` (#1617), read and refused before anything is written. */

/** `--<name> <n>`: a whole number of at least `least`, `fallback` when it is not given. */
export function countOption(
  context: CommandContext,
  name: string,
  fallback: number,
  least: number,
): number {
  const given = textOption(context.values, name);
  if (given === undefined) return fallback;
  const count = Number(given);
  if (Number.isInteger(count) && count >= least) return count;
  throw usageError(
    context.command,
    "usage.option-value",
    `option --${name} needs a whole number of at least ${String(least)}, not "${given}"`,
  );
}

/** `--drain-timeout <seconds>`: the `drainTimeout` the host gives `serveAppHttp`; `undefined` for the adapter's default. */
export function drainTimeoutOption(context: CommandContext): Milliseconds | undefined {
  if (textOption(context.values, "drain-timeout") === undefined) return undefined;
  return seconds(countOption(context, "drain-timeout", 1, 1));
}

/** `--workload <list>`: the names of the application's workloads, when no label of the manifests says which they are. */
export const workloadsOption = (context: CommandContext): readonly string[] =>
  (textOption(context.values, "workload") ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");

/** The platforms by their text. */
const TARGETS: ReadonlyMap<string, DeployTarget> = new Map(
  Object.values(DeployTarget).map((target) => [target, target]),
);

function targetOption(context: CommandContext): DeployTarget {
  const given = requiredText(context.values, "target");
  const target = TARGETS.get(given);
  if (target !== undefined) return target;
  throw usageError(
    context.command,
    "usage.option-value",
    `option --target is one of ${[...TARGETS.keys()].join(", ")} — not "${given}"`,
  );
}

/** What `agboss deploy generate` (or `helm`) is asked for, its defaults filled in: one replica of SQLite, a file of one instance. */
export function deployRequestOf(
  context: CommandContext,
  facts: DeployFacts,
  fixedTarget?: DeployTarget,
): DeployRequest {
  const minReplicas = countOption(context, "min-replicas", 1, 0);
  const maxReplicas = countOption(context, "max-replicas", facts.backend === "sqlite" ? 1 : 4, 1);
  if (minReplicas > maxReplicas)
    throw usageError(
      context.command,
      "usage.option-value",
      `--min-replicas ${String(minReplicas)} is above --max-replicas ${String(maxReplicas)}`,
    );
  const topology = textOption(context.values, "topology") === "split" ? "split" : "unified";
  const withApi = flagOption(context.values, "with-api");
  if (withApi && topology !== "split")
    throw usageError(
      context.command,
      "usage.option-value",
      "option --with-api needs --topology split: the one workload of a unified topology already answers execute and resume",
    );
  return {
    target: fixedTarget ?? targetOption(context),
    topology,
    withApi,
    minReplicas,
    maxReplicas,
    image: textOption(context.values, "image") ?? defaultImageOf(facts),
    keda: flagOption(context.values, "keda"),
  };
}
