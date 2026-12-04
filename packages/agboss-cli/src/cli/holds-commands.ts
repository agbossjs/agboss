/** `agboss holds list | lift | cancel` (#1458, #1453 decisions 45, 53, 78): the executions the framework holds, one command of subcommands. */
import {
  APPLICATION,
  flag,
  PROFILE_OPTIONS,
  text,
  type CommandSpec,
  type OptionSpec,
} from "./options.js";

/** What picks the held executions: by execution, thread, reason and build, within a tenant or every tenant. */
const SELECTION: readonly OptionSpec[] = [
  text("execution", "<id>", "one held execution, by its root execution id"),
  text("thread", "<id>", "one held execution, by its thread"),
  text(
    "reason",
    "<checkpoint-unreadable|required-input-missing|restored-value-invalid>",
    "those held for this reason",
  ),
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
  APPLICATION,
  ...PROFILE_OPTIONS,
];

export const HOLDS_COMMAND: CommandSpec = {
  summary:
    "the executions the framework holds (a checkpoint no key opens, a missing input, a restored value that no longer fits): listed (list), lifted after the cause is fixed (lift), or cancelled with their undo (cancel)",
  usage: "agboss holds <list|lift|cancel> [options]",
  positionals: "list | lift | cancel",
  options: [],
  subcommands: {
    list: {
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
      ],
    },
    lift: {
      summary:
        "lift the hold of the selected executions after the cause is fixed: each continues from the step it was held at, and the time held is not counted against its pauses' deadlines",
      usage:
        "agboss holds lift [--execution <id> | --thread <id>] [--reason <r>] [--build <id>] [--tenant <id> | --all-tenants] (--dry-run | --yes) [--limit N] [--note <text>] [--profile <list>] [--application <path>]",
      options: CHANGE,
    },
    cancel: {
      summary:
        "cancel the selected held executions: each runs its undo now; one whose undo is blocked (an unsealable checkpoint) fails closed and stays held — stop it with app.stop instead",
      usage:
        "agboss holds cancel [--execution <id> | --thread <id>] [--reason <r>] [--build <id>] [--tenant <id> | --all-tenants] (--dry-run | --yes) [--limit N] [--note <text>] [--profile <list>] [--application <path>]",
      options: CHANGE,
    },
  },
};
