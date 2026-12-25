import { byName } from "../../core/order.js";
import { definedOf } from "../../infrastructure/clock.js";
import { WorkflowFinishTextDto } from "../../dto/standard/framework.js";
import {
  listOfElement,
  isListWrapper,
  optional,
  type OutputShape,
  type ValueShape,
} from "../dto-wrappers.js";
import type { ComponentName } from "../registry.js";
import {
  isTextAgent,
  outputOf,
  valueWrite,
  type FlowLaunch,
  type FlowNode,
  type LaunchBranch,
  type ValueWrite,
} from "./flow-graph.js";
import { shapeLabel } from "./labels.js";
import { slotOfValue, writtenValue, type SlotKey } from "./scope.js";

/**
 * What the join of a launch gives (#273): one value per class the branches give — `listOf(XDto)`
 * for a repeated agent, two agents with one `output` and a per-item launch; `optional(XDto)` for a
 * branch a router chooses or a `skip()` drops; nothing for an action without `output`. A
 * branch whose output no join value can carry (a list of lists, a lone `oneOf`) is a problem.
 */

/** One value of a join: the branches that give it, and the shape the join gives for them. */
export interface JoinGroup {
  readonly slot: SlotKey;
  readonly producers: readonly ComponentName[];
  /** Several values of one class (copies, several agents, a per-item launch): always a list. */
  readonly isSeveral: boolean;
  /** What the join writes for it; undefined when nothing can (`problem` says why). */
  readonly shape?: ValueShape;
  readonly problem?: string;
}

/** Looks a node up by name. */
export type NodeLookup = (name: ComponentName) => FlowNode | undefined;

/** What a branch gives: its `output`, a text agent's reply, nothing for an action without one. */
function branchOutput(node: FlowNode | undefined): OutputShape | undefined {
  if (node === undefined) return undefined;
  return isTextAgent(node) ? WorkflowFinishTextDto : outputOf(node);
}

interface Gathered {
  readonly output: OutputShape;
  readonly branches: readonly LaunchBranch[];
}

function gather(launch: FlowLaunch, nodeOf: NodeLookup): readonly Gathered[] {
  const byOutput = new Map<string, Gathered>();
  for (const branch of launch.branches) {
    const output = branchOutput(nodeOf(branch.node));
    if (output === undefined) continue;
    const key = shapeLabel(output);
    const found = byOutput.get(key);
    byOutput.set(key, { output, branches: [...(found?.branches ?? []), branch] });
  }
  return [...byOutput.values()];
}

function groupOf(launch: FlowLaunch, gathered: Gathered): JoinGroup {
  const { output, branches } = gathered;
  const producers = branches.map((branch) => branch.node).sort();
  const copies = branches.reduce((total, branch) => total + branch.copies, 0);
  const isList = launch.items !== undefined || copies > 1;
  const names = producers.join(", ");
  const label = shapeLabel(output);
  const slot = `join:${label}` as SlotKey;
  const isSeveral = isList;
  if (isListWrapper(output))
    return isList
      ? {
          slot,
          producers,
          isSeveral,
          problem: `${names} gives ${label}, several times — a join holds no list of lists; launch it once, or give it one value per run`,
        }
      : withShape(producers, output, false);
  if (isList) return withShape(producers, listOfElement(output), true);
  if (typeof output !== "function")
    return {
      slot,
      producers,
      isSeveral,
      problem: `${names} gives ${label} — a join takes one class per branch; branch it with .toOneOf([…]) on its agent instead`,
    };
  const branch = definedOf(
    branches[0],
    // Stryker disable next-line StringLiteral: the invariant's text, never read while it holds
    "a group has a branch",
  );
  return withShape(producers, branch.isOptional ? optional(output) : output, false);
}

const withShape = (
  producers: readonly ComponentName[],
  shape: ValueShape,
  isSeveral: boolean,
): JoinGroup => ({ slot: slotOfValue(writtenValue(shape).value), producers, isSeveral, shape });

/** The values of a launch's join, in a canonical order. */
export function joinGroupsOf(launch: FlowLaunch, nodeOf: NodeLookup): readonly JoinGroup[] {
  return gather(launch, nodeOf)
    .map((gathered) => groupOf(launch, gathered))
    .sort((first, second) => byName(first.slot, second.slot));
}

/** The values a join writes: one per group that can carry one, derived from the branches (#1270). */
export const valuesOfGroups = (groups: readonly JoinGroup[]): readonly ValueWrite[] =>
  groups.flatMap((group) => (group.shape === undefined ? [] : [valueWrite(group.shape, false)]));

/** The producers of a value the join writes into `slot`: its group's, else every branch. */
export function producersOfSlot(
  launch: FlowLaunch,
  groups: readonly JoinGroup[],
  slot: SlotKey,
): readonly ComponentName[] {
  const group = groups.find((candidate) => candidate.slot === slot);
  return group?.producers ?? launch.branches.map((branch) => branch.node).sort();
}

/** How a message names a launch: `planner-agent → inParallel(researcher-agent, critic-agent)`. */
export function launchLabel(launch: FlowLaunch): string {
  return `${launch.launcher} → ${launch.call}(${launch.listed.join(", ")})`;
}
