import type { Class } from "../../components/injection.js";
import type { CountQuorum } from "../ast.js";
import { declarationOf } from "../decorators/declaration.js";
import { optional, Wrapper, type OptionalWrapper, type ValueShape } from "../dto-wrappers.js";
import type { ComponentName } from "../registry.js";
import type { FlowLaunch } from "./flow-graph.js";
import { joinGroupsOf, type JoinGroup, type NodeLookup } from "./join-groups.js";

/**
 * What a quorum join gives (#279, AC13, AC14). The shape comes from the launch: a repeated agent
 * class, or several agents with one `output`, is `listOf(XDto)` in every form. After
 * `.joinQuorum({ min })` a single answer may be left out — `optional(XDto)` — unless `min` is the
 * number of launched agents; in a group of `.joinQuorumGroups(…)` the agents it lists are counted
 * when it wins, so their values are required, and only theirs are on its path.
 */

/** `min` is the number of launched agents: then every answer is counted (never per item). */
export const isWholeQuorum = (launch: FlowLaunch, quorum: CountQuorum): boolean =>
  launch.items === undefined && quorum.min === launch.listed.length;

/** A single required answer the quorum may leave out becomes `optional(…)`; lists stay lists. */
function mayBeLeftOut(group: JoinGroup): JoinGroup {
  const { shape } = group;
  if (group.isSeveral || typeof shape !== "function") return group;
  return { ...group, shape: optional(shape) };
}

/** The values of `.joinQuorum(…)`: the join's, singles optional unless the quorum is whole. */
export function countQuorumGroupsOf(
  launch: FlowLaunch,
  quorum: CountQuorum,
  nodeOf: NodeLookup,
): readonly JoinGroup[] {
  const groups = joinGroupsOf(launch, nodeOf);
  return isWholeQuorum(launch, quorum) ? groups : groups.map(mayBeLeftOut);
}

/** `optional(…)`: a class reads no `kind`, so no test of its own is needed. */
const isOptionalShape = (shape: object): shape is OptionalWrapper =>
  Reflect.get(shape, "kind") === Wrapper.Optional;

const required = (shape: ValueShape): ValueShape => (isOptionalShape(shape) ? shape.inner : shape);

/** The values of one group: the join's values its agents give — present, a list stays a list. */
export function groupQuorumGroupsOf(
  launch: FlowLaunch,
  targets: readonly ComponentName[],
  nodeOf: NodeLookup,
): readonly JoinGroup[] {
  const listed = new Set(targets);
  return joinGroupsOf(launch, nodeOf).flatMap((group) => {
    const producers = group.producers.filter((producer) => listed.has(producer));
    if (producers.length === 0) return [];
    const { shape } = group;
    if (shape === undefined || group.isSeveral) return [{ ...group, producers }];
    return [{ ...group, producers, shape: required(shape) }];
  });
}

/** A group's targets by name, as listed; an undecorated class keeps its class name. */
export const groupTargetNames = (targets: readonly Class[]): readonly ComponentName[] =>
  targets.map(
    (target) =>
      (declarationOf(target)?.options.name ??
        (target.name || "(anonymous class)")) as ComponentName,
  );
