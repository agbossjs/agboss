import { EraseStatus, type EraseReport } from "@agboss/core";
import type { CommandContext } from "./cli/context.js";

/** What `agboss erase` says of a report: the trees or the actor, then each store's counts, the notices, the undo that is left. */
export const lines = (context: CommandContext, report: EraseReport): void => {
  const { actorPseudonym } = report.selector;
  context.say(
    actorPseudonym === undefined
      ? `${report.status === EraseStatus.DryRun ? "would erase" : "erased"}: ${String(report.trees.total)} execution tree(s), ${String(report.trees.cancelled)} cancelled or already over`
      : `${report.status === EraseStatus.DryRun ? "would pseudonymise" : "pseudonymised"} the actor as ${actorPseudonym} (keyed HMAC; irreversible once the key is rotated out and destroyed)`,
  );
  for (const [store, done] of Object.entries(report.stores))
    for (const [kind, counts] of [
      ["erased", done.erased],
      ["tombstoned", done.tombstoned],
      ["cleared", done.cleared],
      ["anonymised", done.anonymised ?? {}],
    ] as const)
      for (const [collection, count] of Object.entries(counts))
        context.say(`  ${store}.${collection}: ${kind} ${String(count)}`);
  for (const notice of report.notices) context.say(`note: ${notice}`);
  if (report.unfinishedUndo.length > 0)
    context.say(`undo unfinished: ${report.unfinishedUndo.join(", ")}`);
};
