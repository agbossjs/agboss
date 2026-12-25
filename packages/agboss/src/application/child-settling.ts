import type { BuiltApp } from "../app/create-app.js";
import { executionLeasesOf, type AuditLogWriter } from "../app/execution-leases.js";
import { leaseMarksOf } from "../app/lease-marks.js";
import { childLossesOnly } from "../app/root-loss-take.js";
import { takeoverNotesIn } from "../app/takeover-reading.js";
import type { SettlingParts } from "../app/remote/children-ahead.js";
import type { ChildTree } from "../flow/runtime/remote/child-tree.js";
import type { ChildrenSettling } from "../flow/runtime/remote/children-settling.js";
import type { RemoteChildren } from "../flow/runtime/remote/remote-child.js";
import { lazyLoad } from "../infrastructure/clock.js";
import { leasingOf, type Infrastructure } from "../infrastructure/contracts.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { AssembledApplication } from "./assemble.js";
import { childIdleOf } from "./child-idle.js";

/** What the wait for a tree's children on other instances (#1850), and the look at their tree's marks (#1859), are made of. */
export interface ChildSettlingParts {
  /** The instance's workflows, read at the first wait: they are built after their parts. */
  readonly workflows: readonly BuiltApp[];
  readonly infrastructure: Infrastructure;
  readonly auditLog?: AuditLogWriter | undefined;
  readonly log: FrameworkLog;
  /** After how long the wait is told (`compensationTimeout`), and whether the application keeps a history to say it in. */
  readonly assembled: Pick<
    AssembledApplication,
    "compensationTimeout" | "executionRecordRetention"
  >;
}

/**
 * The instance's shared parts, its children's port able to wait for them (#1850), to tell whether anyone runs one (#1882) and to
 * read their tree's marks (#1859); loaded at the first use.
 */
export function withSettling<
  TInstance extends { readonly remoteChildren: Omit<RemoteChildren, "isIdle"> },
>(
  instance: TInstance,
  { workflows, infrastructure, auditLog, log, assembled }: ChildSettlingParts,
): TInstance & { readonly remoteChildren: RemoteChildren } {
  let parts: Promise<SettlingParts> | undefined;
  const partsOf = async (): Promise<SettlingParts> => {
    const { childRegistryOf } = await lazyLoad(import("../app/remote/child-registry.js"));
    const { repository, clock } = leasingOf(infrastructure);
    return {
      queue: infrastructure.childQueue,
      leases: executionLeasesOf(repository, clock, {
        events: auditLog,
        onLost: childLossesOnly,
        ...takeoverNotesIn(infrastructure.executionTrees, workflows[0]?.deps.takeoverLimit),
      }),
      trees: infrastructure.executionTrees,
      calls: infrastructure.outboundCalls,
      clock: infrastructure.clock,
      ...{ log, timeout: assembled.compensationTimeout },
      registry: childRegistryOf(workflows),
      serde: infrastructure.checkpointer.serde,
      history:
        assembled.executionRecordRetention === undefined
          ? undefined
          : infrastructure.executionHistory,
    };
  };
  const partsOnce = (): Promise<SettlingParts> => (parts ??= partsOf());
  const settled = async (call: ChildrenSettling) => {
    const { settledChildren } = await lazyLoad(import("../app/remote/settled-children.js"));
    // the stop's interruption ends the wait: the tree stays unwinding, and another instance waits on
    const signal = AbortSignal.any([call.signal, ...workflows.map((one) => one.interruption)]);
    return settledChildren(await partsOnce(), { ...call, signal });
  };
  const isIdle = childIdleOf(partsOnce);
  let marks: Promise<ChildTree> | undefined;
  const treeOf = async (): Promise<ChildTree> => {
    const { childTreeOf } = await lazyLoad(import("../app/remote/waiting-parent.js"));
    const { repository, clock } = leasingOf(infrastructure);
    return childTreeOf({ leases: leaseMarksOf(repository), clock, isIdle });
  };
  const tree: ChildTree = {
    refusalOf: async (child) => (await (marks ??= treeOf())).refusalOf(child),
    seenRefusalOf: async (child) => (await (marks ??= treeOf())).seenRefusalOf(child),
    isAtRest: async (row) => (await (marks ??= treeOf())).isAtRest(row),
  };
  return { ...instance, remoteChildren: { ...instance.remoteChildren, settled, isIdle, tree } };
}
