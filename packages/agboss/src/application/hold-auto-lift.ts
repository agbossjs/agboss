import type { OwnBuild, OldSnapshot } from "../app/own-build.js";
import { HoldReason, type HeldTree } from "../infrastructure/execution-hold.js";
import type { PausedExecutionRepository } from "../infrastructure/paused-execution.repository.js";
import { BuildStatus, type StartedBuild } from "../manifest/build-status.js";
import { restingProblems } from "../resume/resume-relation.js";
import type { BuildRef, Turn } from "../turns/index.js";
import { pointsOf } from "./build-look.js";
import type { ResolvedHoldPolicy } from "./hold-policy.js";

/**
 * Whether the hold policy may lift a held tree on its own (#1552): only onto a build proven to continue it, never on a
 * guess. Every check fails closed — a fact that cannot be read refuses the lift, and the tree stays held for the
 * escalation and the operator. The proof, in order:
 *
 * 1. the policy lifts this reason, the tree has been held `minHoldAge`, and it was not held more than `maxAttempts`
 *    times (a build that holds it again stops the loop at its cap);
 * 2. this instance registered a build, the hold names the build that raised it, and that is none of this instance's
 *    identities (its build id, its manifest hash, a workflow's `configHash`): never a lift onto the build that held it;
 * 3. this build's rank is not below the one that took the tree last (ADR-0043), and it reads that build's snapshot;
 * 4. every point the tree rests at continues on this build's snapshot (`restingProblems`), its checkpoint opens, and
 *    the values a node will read fit this build's DTOs (the dry run of `restored-check.ts`);
 * 5. a mismatched model snapshot is lifted only by an attested build (another manifest) or an explicit override.
 */

/** What the workflow of the tree's root reads of its checkpoint, read only: whether it opens, and whether its values fit. */
export interface HoldProbe {
  readonly isReadable: boolean;
  readonly doValuesFit: boolean;
}

/** The facts a lift is decided on. */
export interface AutoLiftFacts {
  readonly tree: HeldTree;
  /** The root's record; absent when it is gone (nothing then names the root's workflow). */
  readonly record?: Turn | undefined;
  readonly policy: ResolvedHoldPolicy;
  /** Now, on the clock the hold's `heldAt` was taken on (ms). */
  readonly now: number;
  /** The checkpoint probe of the root's workflow on this instance; absent when this build has no such workflow. */
  readonly probe?: (() => Promise<HoldProbe>) | undefined;
}

/** What the decision reads of the instance. */
export interface AutoLiftSources {
  /** Whether this instance may move the tree (#1665): never lifted onto a build or a profile it is not pinned to. */
  readonly canMove?: ((tree: HeldTree) => Promise<boolean>) | undefined;
  readonly own: OwnBuild;
  readonly build?: StartedBuild | undefined;
  /** The `configHash` of every workflow of this build: an identity a hold may name (`heldByBuildId` of a mid-pass hold). */
  readonly configHashes: ReadonlySet<string>;
  readonly pausedExecutions: Pick<PausedExecutionRepository, "findAllByTenantIdAndRootExecutionId">;
}

/** Why a lift is refused: a stable word, logged and counted, never a value. */
export type AutoLiftRefusal =
  | "disabled"
  | "too-young"
  | "attempts-spent"
  | "unregistered"
  | "same-build"
  | "pinned-elsewhere"
  | "lower-rank"
  | "unreadable-snapshot"
  | "resting-point"
  | "unknown-workflow"
  | "checkpoint-unreadable"
  | "values-unfit"
  | "unsealed-model";

/** The first check of the policy that refuses; none when the policy allows a try. */
function policyRefusal(facts: AutoLiftFacts): AutoLiftRefusal | undefined {
  const { autoLift } = facts.policy;
  if (!autoLift.enabled) return "disabled";
  if (facts.now - facts.tree.hold.heldAt < autoLift.minHoldAge) return "too-young";
  return facts.tree.hold.holdEpoch > autoLift.maxAttempts ? "attempts-spent" : undefined;
}

/** Whether the hold names one of this instance's own identities (or none: then it cannot be proven another). */
function isOwnBuild(sources: AutoLiftSources, ref: BuildRef, heldBy: string | undefined): boolean {
  if (heldBy === undefined) return true;
  return (
    heldBy === ref.buildId || heldBy === sources.build?.buildId || sources.configHashes.has(heldBy)
  );
}

/** The snapshot the tree's last build saved, as this build reads it. */
const snapshotOf = (own: OwnBuild, ref: BuildRef, latest: BuildRef): Promise<OldSnapshot> =>
  latest.snapshotHash === ref.snapshotHash
    ? Promise.resolve({ kind: "snapshot", snapshot: own.snapshot })
    : own.oldSnapshot(latest.snapshotHash);

/** The build checks: identity, rank, snapshot and resting points. */
async function buildRefusal(
  sources: AutoLiftSources,
  facts: AutoLiftFacts,
  workflow: string,
): Promise<AutoLiftRefusal | undefined> {
  const { own } = sources;
  const ref = own.ref;
  // an operator's read of the store registers no build: it has no ref
  if (ref === undefined) return "unregistered";
  if ((await sources.canMove?.(facts.tree)) === false) return "pinned-elsewhere";
  // a variant nobody ran is no fault of the build that said so: it may be the one that runs it now
  const isOfVariant = facts.tree.hold.reason === HoldReason.VariantUnavailable;
  if (!isOfVariant && isOwnBuild(sources, ref, facts.tree.hold.heldByBuildId)) return "same-build";
  const { tenantId, rootExecutionId } = facts.tree;
  const taken = await own.records.executionBuild(tenantId, rootExecutionId);
  // a variant's tree no build took (its worker died as it began) rests nowhere yet: whoever may move it begins it
  if (taken === undefined) return isOfVariant ? undefined : "lower-rank";
  return restingRefusal(sources, facts, { ref, latest: taken.latest, workflow });
}

/** The checks against the build that took the tree last: its rank, its snapshot, and the points the tree rests at. */
async function restingRefusal(
  sources: AutoLiftSources,
  facts: AutoLiftFacts,
  on: { readonly ref: BuildRef; readonly latest: BuildRef; readonly workflow: string },
): Promise<AutoLiftRefusal | undefined> {
  const { own } = sources;
  const { ref, latest, workflow } = on;
  if ((await own.refreshedRank(true)) < latest.buildSequence) return "lower-rank";
  const old = await snapshotOf(own, ref, latest);
  if (old.kind !== "snapshot") return "unreadable-snapshot";
  const points = await pointsOf(sources, facts.tree);
  const fits = points.every(
    (point) => restingProblems(old.snapshot, own.snapshot, point, workflow).length === 0,
  );
  return fits ? undefined : "resting-point";
}

/** A mismatched model snapshot is lifted by an attested build or an explicit override only. */
function modelRefusal(sources: AutoLiftSources, facts: AutoLiftFacts): AutoLiftRefusal | undefined {
  if (facts.tree.hold.reason !== HoldReason.ModelSnapshotMismatch) return undefined;
  const status = sources.build?.status;
  return status === BuildStatus.Attested || status === BuildStatus.Overridden
    ? undefined
    : "unsealed-model";
}

/** The checkpoint checks, on the root's workflow of this build. */
async function checkpointRefusal(facts: AutoLiftFacts): Promise<AutoLiftRefusal | undefined> {
  if (facts.probe === undefined) return "unknown-workflow";
  const probed = await facts.probe();
  if (!probed.isReadable) return "checkpoint-unreadable";
  return probed.doValuesFit ? undefined : "values-unfit";
}

/** Why this instance may not lift the tree now; `undefined` when every check passed. */
export async function autoLiftRefusalOf(
  sources: AutoLiftSources,
  facts: AutoLiftFacts,
): Promise<AutoLiftRefusal | undefined> {
  const early = policyRefusal(facts) ?? modelRefusal(sources, facts);
  if (early !== undefined) return early;
  // a root whose record is gone names no workflow: nothing to prove a lift on
  const workflow = facts.record?.workflow;
  if (workflow === undefined) return "unknown-workflow";
  return (await buildRefusal(sources, facts, workflow)) ?? (await checkpointRefusal(facts));
}
