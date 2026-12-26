import { ForkError } from "../core/error-families/fork-errors.js";
import type { Class } from "../components/injection.js";
import { childrenFirst, withChildWorkflows } from "../flow/analyse/child-workflow.js";
import { ComponentKind } from "../flow/runtime/records.js";
import { stepNodeIdOf } from "../flow/runtime/step-frame.js";
import type { BuiltApp } from "./create-app.js";
import type { ForkExecutionRequest } from "./fork-types.js";
import type { DryRunMocks } from "./simulate-types.js";
import type { ExecutionOptions } from "./types.js";

/** What a fork's request says of how it runs (#1621): a live one takes no mocks, those of a dry one are checked. */

/** The groups of mocks a request may give. */
const MOCK_GROUPS = [
  "tools",
  "actions",
  "a2a",
  "mcp",
  "idempotency",
] as const satisfies readonly (keyof DryRunMocks)[];

/** A cap that is no amount would bound nothing: a comparison with `NaN` is never true. */
function checkCap({ maxSpendUsd, maxTokens }: ForkExecutionRequest): void {
  if (maxSpendUsd !== undefined && !(Number.isFinite(maxSpendUsd) && maxSpendUsd > 0))
    throw new TypeError("app.fork: maxSpendUsd must be an amount above 0");
  if (maxTokens !== undefined && !(Number.isSafeInteger(maxTokens) && maxTokens > 0))
    throw new TypeError("app.fork: maxTokens must be a whole number above 0");
}

/**
 * What a request may not ask for together, refused before anything is read. Mocks and kept answers are a dry run's: a live fork
 * would make each call they are given for. A prompt or a model of its own is not kept with an execution, so what goes on with
 * a live one later — after a pause, on another instance, in a child on a worker — would run on the deployed one.
 */
export function checkRequest(request: ForkExecutionRequest): void {
  checkCap(request);
  const { dryRun, overrides = {}, boundaryMode = "live" } = request;
  if (dryRun !== false) return;
  if (overrides.mocks !== undefined) throw new ForkError.NeedsDryRun({ option: "overrides.mocks" });
  if (boundaryMode !== "live") throw new ForkError.NeedsDryRun({ option: "boundaryMode" });
  for (const option of ["profile", "prompts", "models"] as const)
    if (overrides[option] !== undefined)
      throw new ForkError.UnkeptOverride({ option: `overrides.${option}` });
}

/** The dry run a fork runs under: the caller's own, each mock of its overrides over the one of its name. */
export function dryRunOf({ dryRun, overrides }: ForkExecutionRequest): Exclude<
  ExecutionOptions["dryRun"],
  boolean | undefined
> & {
  readonly mocks: DryRunMocks;
} {
  const own = typeof dryRun === "object" ? dryRun : {};
  const mocks: DryRunMocks = Object.fromEntries(
    MOCK_GROUPS.map((group) => [group, { ...own.mocks?.[group], ...overrides?.mocks?.[group] }]),
  );
  return { ...own, mocks };
}

/** The mocks a fork runs with, by `group.name`: those of its dry run and those of its overrides. */
export const mockNamesOf = (mocks: DryRunMocks): readonly string[] =>
  MOCK_GROUPS.flatMap((group) => Object.keys(mocks[group] ?? {}).map((name) => `${group}.${name}`));

/** A workflow and its child workflows, every child before its parents. */
function treeOf(workflow: BuiltApp, workflows: readonly BuiltApp[]): readonly BuiltApp[] {
  const byClass = new Map<Class, BuiltApp>(workflows.map((one) => [one.bundle.graph.type, one]));
  return childrenFirst(withChildWorkflows([workflow.bundle.graph.type])).flatMap(
    (type) => byClass.get(type) ?? [],
  );
}

const actionNamesOf = ({ bundle }: BuiltApp): readonly string[] =>
  [...bundle.graph.nodes.values()].flatMap((node) =>
    node.kind === ComponentKind.Action ? [stepNodeIdOf(node)] : [],
  );

/**
 * Refuses a mock of a tool or an action no workflow of the tree has: its step would be simulated while the caller believes
 * it mocked. An `a2a`, `mcp` or `idempotency` name is known only when it is called.
 */
export function checkMockTargets(
  mocks: DryRunMocks,
  workflow: BuiltApp,
  workflows: readonly BuiltApp[],
): void {
  const { tools = {}, actions = {} } = mocks;
  // the graph is walked only for a mock to check
  if (Object.keys({ ...tools, ...actions }).length === 0) return;
  const tree = treeOf(workflow, workflows);
  const known = new Set(tree.flatMap(actionNamesOf));
  const action = Object.keys(actions).find((name) => !known.has(name));
  if (action !== undefined)
    throw new ForkError.UnknownOverrideTarget({ overrideKind: "mocks.actions", target: action });
  const tool = Object.keys(tools).find((name) => !tree.some((one) => one.app.hasTool(name)));
  if (tool !== undefined)
    throw new ForkError.UnknownOverrideTarget({ overrideKind: "mocks.tools", target: tool });
}
