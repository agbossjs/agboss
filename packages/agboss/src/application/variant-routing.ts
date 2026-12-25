import type { BuiltApp } from "../app/create-app.js";
import type { ChildRegistry } from "../app/remote/child-registry.js";
import type { OwnBuild } from "../app/own-build.js";
import type { RootRouting, TreePins } from "../app/root-routing.js";
import type { QueuedRootEnd } from "../app/queued-root-end.js";
import { keptAssignment } from "../app/tree-assignment.js";
import { CandidateUnavailableError, type CandidateSets } from "../experiments/candidate-sets.js";
import { lazyLoad } from "../infrastructure/clock.js";
import type { Infrastructure } from "../infrastructure/contracts.js";
import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { QueuedRootExecution } from "../infrastructure/root-execution-queue.repository.js";
import { isOfAborted } from "./aborted-rows.js";
import type { RunShadow } from "./shadow-runner.js";
import type { BuiltApplication } from "./create-app.js";
import { mayRun, type VariantNeeds } from "./canary.js";
import { placeOf } from "./tree-places.js";

/**
 * Where the trees of a profile variant run (#1665, ADR-0048): the tree keeps the profile or the build it was assigned
 * (`tree-assignment.ts`), and every move of it — its first pass, a recovery, an answer, an expiry, a queued child — is made on that
 * profile's workflow set, or by an instance of that build alone, so a tree never changes configuration half way.
 */

/** A tree, by its root. */
interface TreeId {
  readonly tenantId: string;
  readonly rootExecutionId: string | null;
}

/** Why a tree was not moved here: what it is pinned to, and whether a worker alive may move it. */
export interface LeftTree {
  readonly what: string;
  readonly isLive: boolean;
}

/** What came of work on a tree: done where it runs, or left. */
export type InPlace<T> = { readonly done: T } | { readonly left: LeftTree };

/** The sets the trees of an instance run on. */
export interface TreeProfiles extends TreePins {
  /** `work` on the workflow `one` where the tree runs — `one` itself for a tree of control —, or why it is not done here. */
  readonly onTree: <T>(
    tree: TreeId,
    one: BuiltApp,
    work: (workflow: BuiltApp) => Promise<T>,
  ) => Promise<InPlace<T>>;
  /** Whether this instance may go on with a held tree: a canary with its own alone, a profile's when its set is run here. */
  readonly canMove: (tree: ExecutionTree) => Promise<boolean>;
  readonly onPauseOf: RootRouting["onPauseOf"];
  readonly onTreeRegistry: <T>(
    tree: TreeId,
    own: ChildRegistry,
    work: (registry: ChildRegistry) => Promise<T>,
  ) => Promise<T | "left">;
  /** Runs a claimed row: on its variant's set, or on `one` when it names none. */
  readonly run: (row: QueuedRootExecution, one: BuiltApp) => ReturnType<BuiltApp["runQueued"]>;
}

export interface TreeProfileParts {
  readonly infrastructure: Pick<
    Infrastructure,
    "rootQueue" | "pausedExecutions" | "experiments" | "executionTrees"
  >;
  readonly sets: Pick<CandidateSets<BuiltApplication>, "use" | "unavailable">;
  readonly log: FrameworkLog;
  readonly ownBuild?: OwnBuild | undefined;
  /** Whether the instance is a canary: what begins on it is pinned to its build. */
  readonly isCanary: boolean;
  /** Runs a claimed shadow root. */
  readonly shadow: RunShadow;
}

const LOCKED: QueuedRootEnd = { kind: "locked" };

/** The workflow of `set` named `name`: the set has every workflow of the instance. */
function workflowNamed(set: BuiltApplication, name: string): BuiltApp {
  const found = set.workflows.find((one) => one.deps.config.name === name);
  if (found === undefined)
    throw new CandidateUnavailableError(`${name} is no workflow of the profile`);
  return found;
}

/** An aborted variant's row, queued after its rows were released: put back and released, so the next claim runs it on control. */
async function released(
  { infrastructure: { rootQueue } }: TreeProfileParts,
  row: QueuedRootExecution,
): Promise<void> {
  const { tenantId, executionId, claimedAt, experimentId, variantId } = row;
  if (claimedAt === undefined || experimentId === undefined) return;
  await rootQueue.requeueIfClaimed(tenantId, executionId, claimedAt);
  await rootQueue.releasePinnedBuildForExperiment(experimentId, variantId);
}

/** A claimed row run: a shadow's as one, a variant's on its set — or put back while that cannot be built — any other on `one`. */
async function ranRow(
  parts: TreeProfileParts,
  row: QueuedRootExecution,
  one: BuiltApp,
): ReturnType<BuiltApp["runQueued"]> {
  const { targetProfile: profile, executionId, tenantId } = row;
  const isShadow = row.isShadowDryRun === true;
  if (!isShadow && (await isOfAborted(parts.infrastructure, row))) {
    await released(parts, row);
    return undefined;
  }
  if (profile === undefined) return isShadow ? parts.shadow(row, one) : one.runQueued(row);
  try {
    // a shadow is opened and held only once its set is there: one this instance cannot run stays as it was queued
    return await parts.sets.use(profile, (set) =>
      isShadow ? parts.shadow(row, one) : workflowNamed(set, one.deps.config.name).runQueued(row),
    );
  } catch (error) {
    if (!(error instanceof CandidateUnavailableError)) throw error;
    // never on control under the variant's name: the row waits, for this instance or another
    parts.log.warn("experiment.profile-set", `root ${executionId} waits: ${error.message}`, {
      executionId,
      tenantId,
    });
    // passed by from the next claim on; paced only when no claim could be told so
    const isPassedBy = parts.ownBuild !== undefined && parts.sets.unavailable.includes(profile);
    return isPassedBy ? { kind: "left" } : LOCKED;
  }
}

/** Where the trees of the instance are moved. */
function treePinsOf(parts: TreeProfileParts): TreePins & Pick<TreeProfiles, "canMove"> {
  const { infrastructure, ownBuild, isCanary, sets } = parts;
  const { executionTrees } = infrastructure;
  return {
    begun: async (tree) => {
      const targetBuildId = ownBuild?.ref?.buildId;
      if (isCanary) await keptAssignment(executionTrees, tree, { targetBuildId });
    },
    movesHere: async (tree) => (await placeOf(parts, tree)).kind === "here",
    canMove: async (tree) => {
      const place = await placeOf(parts, tree);
      if (place.kind === "profile")
        return sets.use(place.profile, () => Promise.resolve(true)).catch(() => false);
      return place.kind === "here";
    },
  };
}

/** `work` on the set of `profile`; left when the instance cannot run it. */
async function onProfile<T>(
  { sets, ownBuild }: TreeProfileParts,
  { profile, buildId }: VariantNeeds,
  work: (set: BuiltApplication) => Promise<T>,
): Promise<InPlace<T>> {
  try {
    return { done: await sets.use(profile, work) };
  } catch (error) {
    if (!(error instanceof CandidateUnavailableError)) throw error;
    // left to a worker that may run it, however busy it is: only what no worker can run is nobody's
    const isLive = await mayRun(ownBuild, { profile, buildId });
    return { left: { what: `the profile "${profile}"`, isLive } };
  }
}

export function treeProfilesOf(parts: TreeProfileParts): TreeProfiles {
  const { infrastructure } = parts;
  const registries = new WeakMap<BuiltApplication, ChildRegistry>();
  const onTree: TreeProfiles["onTree"] = async ({ tenantId, rootExecutionId }, one, work) => {
    if (rootExecutionId === null) return { done: await work(one) };
    const place = await placeOf(parts, { tenantId, rootExecutionId });
    if (place.kind === "build")
      return { left: { what: `the build ${place.buildId}`, isLive: place.isLive } };
    // never held by a canary: whichever primary worker comes next takes it
    if (place.kind === "primary") return { left: { what: "a primary build", isLive: true } };
    if (place.kind === "here") return { done: await work(one) };
    const { name } = one.deps.config;
    return onProfile(parts, place, (set) => work(workflowNamed(set, name)));
  };
  return {
    ...treePinsOf(parts),
    onTree,
    onPauseOf: async ({ tenantId, pauseId }, workflow, own, work) => {
      const pause = await infrastructure.pausedExecutions.findByTenantIdAndPauseId(
        tenantId,
        pauseId,
      );
      const place = pause === undefined ? undefined : await placeOf(parts, pause);
      if (place?.kind !== "profile") return work(own);
      const at = await onProfile(parts, place, (set) => work(workflowNamed(set, workflow).app));
      // the answer is recorded all the same: an instance that runs the profile takes it
      return "done" in at ? at.done : work(own);
    },
    onTreeRegistry: async (tree, own, work) => {
      if (tree.rootExecutionId === null) return work(own);
      const { tenantId, rootExecutionId } = tree;
      const place = await placeOf(parts, { tenantId, rootExecutionId });
      if (place.kind === "here") return work(own);
      if (place.kind !== "profile") return "left";
      const { childRegistryOf } = await lazyLoad(import("../app/remote/child-registry.js"));
      const ran = await onProfile(parts, place, (set) => {
        const registry = registries.get(set) ?? childRegistryOf(set.workflows);
        registries.set(set, registry);
        return work(registry);
      });
      return "done" in ran ? ran.done : "left";
    },
    run: (row, one) => ranRow(parts, row, one),
  };
}
