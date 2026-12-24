import type { Infrastructure } from "../../infrastructure/contracts.js";
import {
  noticeRowId,
  WakeRefusalKind,
  WakeRefusalReason,
  type WakeRefusal,
  type WakeRow,
} from "../../infrastructure/wake-refusals.js";
import { hours, minutes } from "../../units/index.js";
import type { TreePlan } from "./wake-demand-data.js";

/** The refusals of planted trees (#786): written as a worker writes them, by the version it read before it looked. */

export const APPLICATION = "wake-demand";

type RefusalStores = Pick<Infrastructure, "records"> & {
  readonly leases: Infrastructure["executionLeases"];
};

/** Every row of a planted tree that a worker can refuse, by the kind of work. */
export const rowsOf = (
  tree: Pick<TreePlan, "id" | "tenantId">,
): Readonly<Record<string, WakeRow>> => {
  const { tenantId, id } = tree;
  const of = (kind: WakeRefusalKind, rowId: string): WakeRow => ({ kind, tenantId, rowId });
  return {
    [WakeRefusalKind.Root]: of(WakeRefusalKind.Root, id),
    [WakeRefusalKind.Ending]: of(WakeRefusalKind.Ending, id),
    [WakeRefusalKind.QueuedRoot]: of(WakeRefusalKind.QueuedRoot, id),
    [WakeRefusalKind.QueuedChild]: of(WakeRefusalKind.QueuedChild, `child-${id}`),
    [WakeRefusalKind.Expiry]: of(WakeRefusalKind.Expiry, `pause-${id}`),
    [WakeRefusalKind.Reminder]: of(WakeRefusalKind.Reminder, `pause-${id}`),
    [WakeRefusalKind.Poll]: of(WakeRefusalKind.Poll, `pause-${id}`),
    [WakeRefusalKind.Resend]: of(WakeRefusalKind.Resend, `pause-${id}`),
    [WakeRefusalKind.Notice]: of(
      WakeRefusalKind.Notice,
      noticeRowId(`pause-${id}`, `listener:listener-${id}`),
    ),
  };
};

/** A refusal of `row`, for every build unless `fields` names one. */
export const refusalOf = (
  row: WakeRow,
  version: string,
  fields: Partial<WakeRefusal> = {},
): WakeRefusal => ({
  ...row,
  rootExecutionId: "tree-1",
  application: APPLICATION,
  version,
  reason: WakeRefusalReason.Incompatible,
  wait: { first: hours(24), most: hours(24) },
  ...fields,
});

/** Registers `buildId`, and its rank. */
export const registered = async (
  { records }: Pick<Infrastructure, "records">,
  buildId: string,
): Promise<{ readonly buildId: string; readonly buildSequence: number }> => {
  const { buildSequence } = await records.builds.registerBuild({
    application: APPLICATION,
    buildId,
    snapshotHash: buildId,
    snapshotFormatVersion: 1,
    payload: "{}",
    workflowConfigs: {},
  });
  return { buildId, buildSequence };
};

/** Writes the refusals of a planted tree; a row it does not have is refused by nobody. */
export async function plantRefusals(stores: RefusalStores, tree: TreePlan): Promise<void> {
  const { leases } = stores;
  if (tree.refusedKinds.length === 0) return;
  const build =
    tree.refusedBy === "everybody" ? undefined : await registered(stores, tree.refusedBy);
  for (const kind of tree.refusedKinds) {
    const row = rowsOf(tree)[kind];
    const version = row === undefined ? undefined : await leases.wakeVersionOf?.(row);
    if (row === undefined || version === undefined) continue;
    await leases.refuseWake?.(
      refusalOf(row, version, {
        rootExecutionId: tree.id,
        build,
        wait: { first: minutes(30), most: minutes(30) },
      }),
    );
  }
}
