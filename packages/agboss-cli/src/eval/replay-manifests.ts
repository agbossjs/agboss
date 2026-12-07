import {
  checkEvalSuite,
  judgeReplayManifestOf,
  modelJudgesOf,
  nodeReplayManifestOf,
  stepNodesOf,
  stepReplayManifestOf,
  type FoundEvalSuite,
  type ReplayManifest,
  type ReplayWorld,
} from "@agboss/core/internal";
import { isNodeSuite } from "./run-shared.js";

/** The manifests of a run's suites: a suite of one node's node, a workflow suite's steps by node, every model judge. */
export interface Manifests {
  readonly nodes: Map<string, ReplayManifest | undefined>;
  readonly steps: Map<string, ReplayManifest>;
  readonly judges: Map<string, ReplayManifest>;
}

/** What one suite rests on: its node (a suite of one node) or the agents and model routers of its workflow, and its model judges. */
export async function addManifestsOf(
  into: Manifests,
  world: ReplayWorld,
  found: FoundEvalSuite,
  meta: ReturnType<typeof checkEvalSuite>,
): Promise<void> {
  if (isNodeSuite(found)) into.nodes.set(found.name, await nodeReplayManifestOf(world, meta));
  else
    for (const node of stepNodesOf(world.assembled, meta))
      into.steps.set(`${found.name}\0${node.id}`, await stepReplayManifestOf(world, meta, node));
  for (const judge of modelJudgesOf(meta))
    into.judges.set(
      `${found.name}\0${judge.meta.name}`,
      judgeReplayManifestOf(world, judge.cls, meta),
    );
}
