import { EraseStatus, type EraseReport } from "@agboss/core";
import type { CommandContext } from "./cli/context.js";
import { forkLines } from "./erase-forks.js";

const headlineOf = ({ status, selector, trees }: EraseReport): string => {
  const isDryRun = status === EraseStatus.DryRun;
  const { actorPseudonym } = selector;
  return actorPseudonym === undefined
    ? `${isDryRun ? "would erase" : "erased"}: ${String(trees.total)} execution tree(s), ${String(trees.cancelled)} cancelled or already over`
    : `${isDryRun ? "would pseudonymise" : "pseudonymised"} the actor as ${actorPseudonym} (keyed HMAC; irreversible once the key is rotated out and destroyed)`;
};

/** What `agboss erase` says of a report: the trees or the actor, then each store's counts, the notices, the undo that is left. */
export const lines = (context: CommandContext, report: EraseReport): void => {
  context.say(headlineOf(report));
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
  for (const line of forkLines(report)) context.say(line);
  if (report.unfinishedUndo.length > 0)
    context.say(`undo unfinished: ${report.unfinishedUndo.join(", ")}`);
};
