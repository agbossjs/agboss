/** `agboss snapshots export | activate` (#1465, ADR-0043): the resume snapshots a store holds, and the rollback that gives a build the top rank. */
import type { CommandSpec, ExitCodeDoc } from "./command-spec.js";
import { EXIT } from "./command-spec.js";
import { REMOTE_OPTIONS } from "./operator-option-specs.js";
import { APPLICATION, flag, PROFILE_OPTIONS, text } from "./options.js";

/** What an activation ends with. */
const ACTIVATE_EXITS: readonly [ExitCodeDoc, ...ExitCodeDoc[]] = [
  EXIT.ok,
  {
    code: 2,
    meaning:
      "usage, or an activation with neither --dry-run nor --yes (usage.confirmation-required)",
  },
  {
    code: 3,
    meaning: "the application never registered this build (snapshots.unknown-build)",
  },
  EXIT.outcomeUnknown,
];

export const SNAPSHOTS_COMMAND: CommandSpec = {
  category: "Runtime & Operations",
  description:
    "A paused execution crosses a deployment only on a build that can continue it (Guarantees R11). export reads what the application's store holds of that: every resume snapshot with its builds by rank and how many executions rest at each point, the file agboss check compares a new build against before a deployment. activate is the rollback: it gives a registered build the highest rank, so that the executions a newer build took last, and held when no build could continue them, are lifted (agboss holds lift) and continued by it. Neither registers the checkout they run from.",
  summary:
    "the resume snapshots of the application's store: exported with their builds and the number of executions resting at each point (export), or a build given the top rank for a rollback (activate)",
  usage: "agboss snapshots <export|activate> [options]",
  positionals: "export | activate",
  options: [],
  subcommands: {
    export: {
      category: "Runtime & Operations",
      summary:
        "every resume snapshot the store holds: its builds by rank (and which are alive) and the pauses resting at each of its points; the file agboss check compares a new build against",
      usage: "agboss snapshots export [--profile <list>] [--application <path>] [--json]",
      options: [APPLICATION, ...PROFILE_OPTIONS, ...REMOTE_OPTIONS],
      description:
        "Reads the store the application is configured with: each snapshot with its builds (buildId, rank, whether an instance is alive) and the number of executions resting at each workflow › node. With --json the envelope's result is the export: save it to a file and give the file (or its folder) to agboss check as the snapshot to compare against. It changes nothing and registers no build.",
      examples: [{ command: "agboss snapshots export --json" }],
      layer: "operations",
      cost: "free",
      network: "optional",
      mutates: "read-only",
      interactive: "headless",
      exitCodes: [EXIT.ok, EXIT.usage],
      seeAlso: ["agboss check", "agboss snapshots activate"],
    },
    activate: {
      category: "Runtime & Operations",
      summary:
        "roll back to a build: give it the highest rank, so the executions a newer build took last can be lifted and continued by it",
      usage:
        "agboss snapshots activate --build <buildId> (--dry-run | --yes) [--profile <list>] [--application <path>] [--json]",
      options: [
        text(
          "build",
          "<buildId>",
          "the build to activate: its buildId as snapshots export and holds list show it",
        ),
        flag("dry-run", "show the rank the build would take and change nothing"),
        flag(
          "yes",
          "activate without asking: required when stdin is not a terminal (and no --dry-run)",
        ),
        APPLICATION,
        ...PROFILE_OPTIONS,
        ...REMOTE_OPTIONS,
      ],
      description:
        "Moves the rank of a registered build above every other (the highest plus one). An instance of that build adopts it at its next heartbeat (or within five seconds when it meets an execution of a higher rank), and agboss holds lift of what no build could continue is then accepted. Changes the store, so it needs --dry-run or --yes (usage.confirmation-required otherwise). A build the application never registered is snapshots.unknown-build (exit 3).",
      examples: [
        {
          command: "agboss snapshots activate --build 7f3a9c --dry-run --json",
          description: "which rank it would take",
        },
        { command: "agboss snapshots activate --build 7f3a9c --yes --json" },
      ],
      layer: "operations",
      cost: "free",
      network: "optional",
      mutates: "writes-store",
      interactive: "headless",
      exitCodes: ACTIVATE_EXITS,
      seeAlso: ["agboss snapshots export", "agboss holds lift"],
    },
  },
};
