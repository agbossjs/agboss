import { assignmentOf, type TreeAssignment } from "../app/tree-assignment.js";
import type { OwnBuild } from "../app/own-build.js";
import type { Infrastructure } from "../infrastructure/contracts.js";
import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";

/** Where a tree may be moved, as this instance sees it (#1665, ADR-0048). */
export type TreePlace =
  /** By this instance's own workflows. */
  | { readonly kind: "here" }
  /** By the workflow set of its variant's profile; `buildId`: on instances of that build alone, this one among them. */
  | { readonly kind: "profile"; readonly profile: string; readonly buildId?: string | undefined }
  /** By the instances of its build alone; `isLive` while a worker of it is. */
  | { readonly kind: "build"; readonly buildId: string; readonly isLive: boolean }
  /** By a primary worker: this instance is a canary, and the tree is not pinned to its build. */
  | { readonly kind: "primary" };

export interface TreePlaceParts {
  readonly infrastructure: Pick<Infrastructure, "executionTrees" | "rootQueue">;
  readonly ownBuild?: OwnBuild | undefined;
  /** Whether the instance is a canary: it moves only the trees pinned to its build. */
  readonly isCanary: boolean;
}

const HERE: TreePlace = { kind: "here" };
const PRIMARY: TreePlace = { kind: "primary" };

async function isLive(own: OwnBuild | undefined, buildId: string): Promise<boolean> {
  if (own === undefined) return false;
  const live = await own.records.liveBuilds(own.application, own.aliveSince());
  return live.some((one) => one.buildId === buildId);
}

/** The place of a tree with `assignment`: one pinned to no build is a primary worker's, where the rules of ADR-0043 hold. */
async function placeWith(
  { ownBuild, isCanary }: TreePlaceParts,
  { targetBuildId: buildId, targetProfile: profile }: TreeAssignment,
): Promise<TreePlace> {
  if (buildId !== undefined && buildId !== ownBuild?.ref?.buildId)
    return { kind: "build", buildId, isLive: await isLive(ownBuild, buildId) };
  if (buildId === undefined && isCanary) return PRIMARY;
  return profile === undefined ? HERE : { kind: "profile", profile, buildId };
}

export async function placeOf(parts: TreePlaceParts, tree: ExecutionTree): Promise<TreePlace> {
  const { executionTrees, rootQueue } = parts.infrastructure;
  const assignment = await assignmentOf(executionTrees, rootQueue, tree);
  return placeWith(parts, assignment ?? {});
}
