import type { AppDeps } from "../app/app-deps.js";
import { isCheckpointUnreadable } from "../app/checkpoint-readable.js";
import type { HeldExecutionLease } from "../app/execution-leases.js";
import { executionLeasesOf, type AuditLogWriter } from "../app/execution-leases.js";
import { takeoverNotesIn } from "../app/takeover-reading.js";
import { lossOfAnyRoot } from "../app/root-loss-take.js";
import type { OwnBuild } from "../app/own-build.js";
import { assertRestoredValuesFitOf } from "../app/restored-check.js";
import { unreadOf } from "../app/unread-tree.js";
import type { ChannelSender } from "../channels/channel-sender.js";
import type { Class } from "../components/injection.js";
import { ComponentKind } from "../flow/runtime/records.js";
import { declarationOf } from "../flow/decorators/declaration.js";
import { RestoredValueInvalidError } from "../flow/runtime/hold-errors.js";
import { leasingOf, type Infrastructure } from "../infrastructure/contracts.js";
import { LeaseTakeoverReason } from "../infrastructure/execution-audit-log.repository.js";
import type { HeldTree } from "../infrastructure/execution-hold.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { StartedBuild } from "../manifest/build-status.js";
import { executionVersions } from "../run/versions.js";
import type { Turn } from "../turns/index.js";
import type { HoldProbe } from "./hold-auto-lift.js";
import type { NoticeLease } from "./hold-notices.js";
import type { HoldPolicy } from "./hold-policy.js";
import {
  holdPolicyLookOf,
  type HoldPolicyActionRecord,
  type HoldPolicyWorkflow,
} from "./hold-policy-look.js";

/**
 * The hold policy's look built from the instance's parts (#1552), loaded with its first tick: the root import loads
 * none of it. Each workflow of the build gives its policy, its read-only checkpoint probe, its `app.cancel` and the
 * application's channel instances.
 */

/** One workflow of the instance, as the look is built from it. */
export interface HoldWorkflowParts {
  readonly deps: AppDeps;
  readonly bundle: { readonly graph: { readonly type: Class } };
  readonly app: {
    cancel(
      ...call: Parameters<HoldPolicyWorkflow["cancel"]>
    ): Promise<{ readonly cancelled: boolean }>;
    resolve<T>(token: Class<T>): T;
  };
}

/** What the look is built from. */
export interface HoldPolicyParts {
  readonly ownBuild: OwnBuild;
  readonly build?: StartedBuild | undefined;
  readonly infrastructure: Infrastructure;
  readonly log: FrameworkLog;
  readonly application?: HoldPolicy | undefined;
  readonly auditLog?: AuditLogWriter | undefined;
  /** Whether this instance may move a held tree (#1665). */
  readonly canMove?: ((tree: HeldTree) => Promise<boolean>) | undefined;
  readonly onAction?: ((record: HoldPolicyActionRecord) => void) | undefined;
}

/** `@Workflow({ holdPolicy })` of a workflow class, as declared. */
export const holdPolicyOf = (workflow: Class): HoldPolicy | undefined => {
  const declared = declarationOf(workflow);
  return declared?.kind === ComponentKind.Workflow ? declared.options.holdPolicy : undefined;
};

const UNREADABLE: HoldProbe = { isReadable: false, doValuesFit: false };

/** Reads a held tree's checkpoint on the workflow, changing nothing; one that took its readers down (#1878) is not read. */
async function probed(
  { deps, trees }: { readonly deps: AppDeps; readonly trees: Infrastructure["executionTrees"] },
  tree: HeldTree,
  record: Turn,
): Promise<HoldProbe> {
  if ((await unreadOf(trees, tree)) !== undefined) return UNREADABLE;
  const state = {
    runId: tree.rootExecutionId,
    threadId: record.threadId,
    tenantId: tree.tenantId,
    startedVersion: record.configVersion ?? deps.config.version,
  };
  if (await isCheckpointUnreadable(deps, state)) return UNREADABLE;
  try {
    await assertRestoredValuesFitOf(deps, state);
    return { isReadable: true, doValuesFit: true };
  } catch (error) {
    if (error instanceof RestoredValueInvalidError) return { isReadable: true, doValuesFit: false };
    throw error;
  }
}

/** The look's facet of one workflow. */
const facetOf = (
  workflow: HoldWorkflowParts,
  trees: Infrastructure["executionTrees"],
): HoldPolicyWorkflow => ({
  holdPolicy: holdPolicyOf(workflow.bundle.graph.type),
  probe: (tree, record) => probed({ deps: workflow.deps, trees }, tree, record),
  cancel: (threadId, options) => workflow.app.cancel(threadId, options),
  channelOf: (channel) => workflow.app.resolve(channel) as ChannelSender,
});

/** The tree's lease when it is free now, its takeover recorded in the audit log like any other. */
function leaseTakerOf(
  parts: HoldPolicyParts,
  workflows: readonly HoldWorkflowParts[],
): (tree: HeldTree) => Promise<NoticeLease | undefined> {
  const leasing = leasingOf(parts.infrastructure);
  const depsOf = new Map(workflows.map(({ deps }) => [deps.config.name, deps]));
  const leases = executionLeasesOf(leasing.repository, leasing.clock, {
    events: parts.auditLog,
    // a tree lifted since the look read it may have lost its holder: the look gives the lease back, so it tells the loss (#1850)
    onLost: lossOfAnyRoot(parts.infrastructure.records, (name) => depsOf.get(name)),
    ...takeoverNotesIn(parts.infrastructure.executionTrees, workflows[0]?.deps.takeoverLimit),
  });
  return async (tree) => {
    const held: HeldExecutionLease | undefined = await leases.tryHold(tree, {
      reason: LeaseTakeoverReason.Recovered,
    });
    if (held === undefined) return undefined;
    const { token } = held;
    // a lease taken now is never yielded: one without a token fences nothing, so it is given back
    if (token === undefined) {
      await held.release();
      return undefined;
    }
    return { token, release: () => held.release() };
  };
}

/** The look over the instance's workflows. */
export function holdPolicyLookFor(
  parts: HoldPolicyParts,
  workflows: readonly HoldWorkflowParts[],
): { readonly name: string; readonly run: () => Promise<void> } {
  return holdPolicyLookOf({
    own: parts.ownBuild,
    build: parts.build,
    infrastructure: parts.infrastructure,
    log: parts.log,
    application: parts.application,
    workflows: new Map(
      workflows.map((one) => [
        one.deps.config.name,
        facetOf(one, parts.infrastructure.executionTrees),
      ]),
    ),
    configHashes: new Set(workflows.map((one) => executionVersions(one.deps).configHash)),
    canMove: parts.canMove,
    takeLease: leaseTakerOf(parts, workflows),
    onAction: parts.onAction,
  });
}
