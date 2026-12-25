/** What the subcommands of `agboss erase` share (#1471): the tenant option, the exit codes and the common facts of a leaf. */
import type { ExitCodeDoc } from "./command-spec.js";
import { EXIT } from "./command-spec.js";
import { text } from "./options.js";

export const TENANT = text("tenant", "<id>", "the tenant (the default tenant when none is named)");

/** What an erasure ends with. */
export const USAGE_EXIT: ExitCodeDoc = {
  code: 2,
  meaning:
    "usage, or an erasure with neither --dry-run nor --confirm/--yes (usage.confirmation-required)",
};

export const UNKNOWN_JOB_EXIT: ExitCodeDoc = {
  code: 3,
  meaning: "no erasure request has this id (erase.unknown-job)",
};

export const EXITS: readonly [ExitCodeDoc, ...ExitCodeDoc[]] = [
  EXIT.ok,
  USAGE_EXIT,
  {
    code: 4,
    meaning:
      "conflict: an undo did not drain in time (erase.blocked-by-undo): the block stays, nothing was erased; call again with --abandon-undo to go on; or the data is erased and a live fork of it is not yet (erase.waiting-for-forks): the recovery sweep ends the request; or some executions could not be cancelled, read or marked (erase.trees-failed): the others had their turn, the request is not finished; or an actor is the one assignee of open pauses (erase.blocked-by-open-pauses): nothing changed, reassign them or pass --reassign-open-pauses-to",
  },
  {
    code: 3,
    meaning:
      "an actor request on an application with no anonymisation key (erase.no-anonymisation-key): name anonymisationSecret or piiSecret in its @DatabaseStorage",
  },
  EXIT.outcomeUnknown,
];

export const LEAF = {
  category: "Runtime & Operations",
  layer: "operations",
  cost: "free",
  network: "optional",
  mutates: "writes-store",
  interactive: "headless",
  exitCodes: EXITS,
  seeAlso: ["agboss holds list"],
} as const;
