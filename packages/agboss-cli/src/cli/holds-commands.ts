/** `agboss holds list | lift | cancel` (#1458, #1453 decisions 45, 53, 78): the executions the framework holds, one command of subcommands. */
import type { CommandSpec, ExitCodeDoc } from "./command-spec.js";
import { EXIT } from "./command-spec.js";
import { HoldReason } from "@agboss/core";
import { ACTOR, ORG, REMOTE_OPTIONS } from "./operator-options.js";
import { APPLICATION, flag, PROFILE_OPTIONS, text, type OptionSpec } from "./options.js";

/** Every hold reason, from the enum: a new reason is a choice here without a list to edit. */
const REASONS: readonly string[] = Object.values(HoldReason);

/** What picks the held executions: by execution, thread, reason and build, within a tenant or every tenant. */
const SELECTION: readonly OptionSpec[] = [
  text("execution", "<id>", "one held execution, by its root execution id"),
  text("thread", "<id>", "one held execution, by its thread"),
  text("reason", `<${REASONS.join("|")}>`, "those held for this reason", { choices: REASONS }),
  text(
    "build",
    "<id>",
    "those held by this build (the configHash `holds list` shows): what a rollback lifts in one call",
  ),
  text("tenant", "<id>", "the tenant whose held executions (default tenant when none is named)"),
  flag("all-tenants", "every tenant's held executions (instead of --tenant)"),
];

/** What a bulk call that changes something takes: a dry run, or the confirmation a non-interactive call needs. */
const CHANGE: readonly OptionSpec[] = [
  ...SELECTION,
  flag("dry-run", "show which executions would be changed and change nothing"),
  flag(
    "yes",
    "change them without asking: required when stdin is not a terminal (and no --dry-run)",
  ),
  text("limit", "N", "the most executions one call changes (1 to 1000)", { default: "100" }),
  text("note", "<text>", "why, as the thread's status history keeps it"),
  ACTOR,
  ORG,
  APPLICATION,
  ...PROFILE_OPTIONS,
  ...REMOTE_OPTIONS,
];

/** What a bulk change ends with: a change that failed on some executions leaves their holds standing. */
const CHANGE_EXITS: readonly [ExitCodeDoc, ...ExitCodeDoc[]] = [
  EXIT.ok,
  {
    code: 2,
    meaning: "usage, or a change with neither --dry-run nor --yes (usage.confirmation-required)",
  },
  { code: 4, meaning: "conflict: some executions could not be changed, their holds stand" },
  EXIT.outcomeUnknown,
];

export const HOLDS_COMMAND: CommandSpec = {
  category: "Runtime & Operations",
  description:
    "An execution the framework cannot continue safely (its checkpoint no key opens, a required input missing, a restored value that no longer fits) is held, not failed. list reads them a page at a time; lift continues them after the cause is fixed; cancel runs their undo now. A change needs --dry-run (shows which, changes nothing) or --yes: where nobody can answer, nothing is asked.",
  summary:
    "the executions the framework holds (a checkpoint no key opens, a missing input, a restored value that no longer fits): listed (list), lifted after the cause is fixed (lift), or cancelled with their undo (cancel)",
  usage: "agboss holds <list|lift|cancel> [options]",
  positionals: "list | lift | cancel",
  options: [],
  subcommands: {
    list: {
      category: "Runtime & Operations",
      summary:
        "the held executions, a page at a time: id, thread, reason, build, when held, and whether a lift began",
      usage:
        "agboss holds list [--execution <id> | --thread <id>] [--reason <r>] [--build <id>] [--tenant <id> | --all-tenants] [--limit N] [--cursor <c>] [--profile <list>] [--application <path>]",
      options: [
        ...SELECTION,
        text("limit", "N", "the most executions one page holds (1 to 1000)", { default: "100" }),
        text("cursor", "<c>", "where to continue: the next cursor of the page before"),
        APPLICATION,
        ...PROFILE_OPTIONS,
        ...REMOTE_OPTIONS,
      ],
      description:
        "Lists the held executions of the tenant (or of every tenant) a page at a time, newest first, grouped by reason and the build that held them: per group the count, the age of the oldest, what to do about that reason and the command to run; then each execution: id, thread, reason, the build that held it, when, and whether a lift began. With --json the result carries items, groups (reason, heldByBuildId, count, oldestHeldAt, oldestAgeMs, recommendedAction, recommendedCommand), truncated and nextCursor; pass nextCursor back as --cursor.",
      examples: [
        { command: "agboss holds list --all-tenants --limit 50 --json" },
        {
          command: "agboss holds list --reason model-snapshot-mismatch --all-tenants --json",
          description:
            "items, and groups by (reason, build) with the recommended action and command",
        },
        { command: "agboss holds list --reason checkpoint-unreadable --tenant acme --json" },
      ],
      layer: "operations",
      cost: "free",
      network: "optional",
      mutates: "read-only",
      interactive: "headless",
      exitCodes: [EXIT.ok, EXIT.usage],
      seeAlso: ["agboss holds lift", "agboss holds cancel"],
    },
    lift: {
      category: "Runtime & Operations",
      summary:
        "lift the hold of the selected executions after the cause is fixed: each continues from the step it was held at, and the time held is not counted against its pauses' deadlines",
      usage:
        "agboss holds lift [--execution <id> | --thread <id>] [--reason <r>] [--build <id>] [--tenant <id> | --all-tenants] (--dry-run | --yes) [--limit N] [--note <text>] [--actor <id> [--org <orgId>]] [--profile <list>] [--application <path>]",
      options: CHANGE,
      description:
        "Lifts the hold of the executions the selection matches: each continues from the step it was held at. Changes executions, so it needs --dry-run or --yes (usage.confirmation-required otherwise).",
      examples: [
        {
          command: "agboss holds lift --build 7f3a9c --all-tenants --dry-run --json",
          description: "which would be lifted",
        },
        { command: "agboss holds lift --build 7f3a9c --all-tenants --yes --json" },
      ],
      layer: "operations",
      cost: "free",
      network: "optional",
      mutates: "writes-store",
      interactive: "headless",
      exitCodes: CHANGE_EXITS,
      seeAlso: ["agboss holds list", "agboss holds cancel"],
    },
    cancel: {
      category: "Runtime & Operations",
      summary:
        "cancel the selected held executions: each runs its undo now; one whose undo is blocked (an unsealable checkpoint) fails closed and stays held — stop it with app.stop instead",
      usage:
        "agboss holds cancel [--execution <id> | --thread <id>] [--reason <r>] [--build <id>] [--tenant <id> | --all-tenants] (--dry-run | --yes) [--limit N] [--note <text>] [--actor <id> [--org <orgId>]] [--profile <list>] [--application <path>]",
      options: CHANGE,
      description:
        "Cancels the executions the selection matches: each runs its undo now. One whose undo is blocked fails closed and stays held. Changes executions, so it needs --dry-run or --yes (usage.confirmation-required otherwise).",
      examples: [
        { command: "agboss holds cancel --execution ex-123 --dry-run --json" },
        { command: "agboss holds cancel --execution ex-123 --yes --note stale-order --json" },
      ],
      layer: "operations",
      cost: "free",
      network: "optional",
      mutates: "writes-store",
      interactive: "headless",
      exitCodes: CHANGE_EXITS,
      seeAlso: ["agboss holds list", "agboss holds lift"],
    },
  },
};
