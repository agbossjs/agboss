import type { BuiltApp } from "../app/create-app.js";
import type { ChildRegistry } from "../app/remote/child-registry.js";
import type { RootRouting } from "../app/root-routing.js";
import type { QueuedRootEnd } from "../app/run-queued-root.js";
import { CandidateUnavailableError, type CandidateSets } from "../experiments/candidate-sets.js";
import { lazyLoad } from "../infrastructure/clock.js";
import type { Infrastructure } from "../infrastructure/contracts.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { QueuedRootExecution } from "../infrastructure/root-execution-queue.repository.js";
import type { RunShadow } from "./shadow-runner.js";
import type { BuiltApplication } from "./create-app.js";

/**
 * Where the trees of a profile variant run (#1665, ADR-0048): the root's queue row names the profile it was assigned, and every
 * move of the tree — its first pass, a recovery, an answer, an expiry, a queued child — is made on that profile's workflow set,
 * so a tree never changes configuration half way.
 */

/** A tree, by its root. */
interface TreeId {
  readonly tenantId: string;
  readonly rootExecutionId: string | null;
}

/** The sets the trees of an instance run on. */
export interface TreeProfiles {
  /** `work` on the workflow `one` of the set the tree runs on; on `one` itself for a tree of control. */
  readonly onTree: <T>(
    tree: TreeId,
    one: BuiltApp,
    work: (workflow: BuiltApp) => Promise<T>,
  ) => Promise<T>;
  readonly onPauseOf: RootRouting["onPauseOf"];
  readonly onTreeRegistry: <T>(
    tree: TreeId,
    own: ChildRegistry,
    work: (registry: ChildRegistry) => Promise<T>,
  ) => Promise<T>;
  /** Runs a claimed row: on its variant's set, or on `one` when it names none. */
  readonly run: (row: QueuedRootExecution, one: BuiltApp) => ReturnType<BuiltApp["runQueued"]>;
}

export interface TreeProfileParts {
  readonly infrastructure: Pick<Infrastructure, "rootQueue" | "pausedExecutions" | "experiments">;
  readonly sets: Pick<CandidateSets<BuiltApplication>, "use">;
  readonly log: FrameworkLog;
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

/** Whether the row's variant was aborted — or its experiment is gone — since the row was queued. */
async function isAborted(
  { infrastructure }: TreeProfileParts,
  row: QueuedRootExecution,
): Promise<boolean> {
  if (row.experimentId === undefined) return false;
  const record = await infrastructure.experiments.find(row.experimentId);
  const variant = record?.variants.find((one) => one.variantId === row.variantId);
  return variant === undefined || variant.status.startsWith("aborted");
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
  if (row.isShadowDryRun === true) return parts.shadow(row, one);
  const { targetProfile: profile, executionId, tenantId } = row;
  if (profile === undefined) return one.runQueued(row);
  if (await isAborted(parts, row)) {
    await released(parts, row);
    return undefined;
  }
  try {
    return await parts.sets.use(profile, (set) =>
      workflowNamed(set, one.deps.config.name).runQueued(row),
    );
  } catch (error) {
    if (!(error instanceof CandidateUnavailableError)) throw error;
    // never on control under the variant's name: the row waits, for this instance or another
    parts.log.warn("experiment.profile-set", `root ${executionId} waits: ${error.message}`, {
      executionId,
      tenantId,
    });
    return LOCKED;
  }
}

export function treeProfilesOf(parts: TreeProfileParts): TreeProfiles {
  const { infrastructure, sets } = parts;
  const registries = new WeakMap<BuiltApplication, ChildRegistry>();
  const profileOf = async ({ tenantId, rootExecutionId }: TreeId): Promise<string | undefined> => {
    if (rootExecutionId === null) return undefined;
    const row = await infrastructure.rootQueue.findByTenantIdAndExecutionId(
      tenantId,
      rootExecutionId,
    );
    return row?.targetProfile;
  };
  const onTree: TreeProfiles["onTree"] = async (tree, one, work) => {
    const profile = await profileOf(tree);
    return profile === undefined
      ? work(one)
      : sets.use(profile, (set) => work(workflowNamed(set, one.deps.config.name)));
  };
  return {
    onTree,
    onPauseOf: async ({ tenantId, pauseId }, workflow, own, work) => {
      const pause = await infrastructure.pausedExecutions.findByTenantIdAndPauseId(
        tenantId,
        pauseId,
      );
      const profile = pause === undefined ? undefined : await profileOf(pause);
      return profile === undefined
        ? work(own)
        : sets.use(profile, (set) => work(workflowNamed(set, workflow).app));
    },
    onTreeRegistry: async (tree, own, work) => {
      const profile = await profileOf(tree);
      if (profile === undefined) return work(own);
      const { childRegistryOf } = await lazyLoad(import("../app/remote/child-registry.js"));
      return sets.use(profile, (set) => {
        const registry = registries.get(set) ?? childRegistryOf(set.workflows);
        registries.set(set, registry);
        return work(registry);
      });
    },
    run: (row, one) => ranRow(parts, row, one),
  };
}

/** The workflows of an instance with their variants' trees moved on the sets of their profiles. */
export const routedWorkflows = (
  workflows: readonly BuiltApp[],
  trees: Pick<TreeProfiles, "onTree" | "run">,
): readonly BuiltApp[] =>
  workflows.map((one) => {
    const ofRecord = <T>(
      record: { readonly tenantId: string; readonly runId: string | null },
      work: (workflow: BuiltApp) => Promise<T>,
    ): Promise<T> =>
      trees.onTree({ tenantId: record.tenantId, rootExecutionId: record.runId }, one, work);
    return {
      ...one,
      runQueued: (row) => trees.run(row, one),
      recover: (record, signal) => ofRecord(record, (on) => on.recover(record, signal)),
      expire: (record, ...rest) => ofRecord(record, (on) => on.expire(record, ...rest)),
      closeOrphan: (record) => ofRecord(record, (on) => on.closeOrphan(record)),
      wakeAnswered: (record) => ofRecord(record, (on) => on.wakeAnswered(record)),
      wakeParked: (record) => ofRecord(record, (on) => on.wakeParked(record)),
      resend: (pause, ...rest) => trees.onTree(pause, one, (on) => on.resend(pause, ...rest)),
      poll: (pause, ...rest) => trees.onTree(pause, one, (on) => on.poll(pause, ...rest)),
    };
  });
