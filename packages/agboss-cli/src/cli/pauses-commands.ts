/** `agboss pauses list | answer | reassign | timeout` (#1624): the open pauses of the application, one command of subcommands. */
import { PauseStatus } from "@agboss/core";
import type { CommandSpec } from "./command-spec.js";
import { EXIT } from "./command-spec.js";
import { flag, text } from "./options.js";
import { ALL_TENANTS, OPERATOR_REMOTE, TENANT } from "./operator-options.js";
import { CALLER, PAUSE_CHANGE_COMMANDS } from "./pauses-change-commands.js";

const STATUSES: readonly string[] = Object.values(PauseStatus);

export const PAUSES_COMMAND: CommandSpec = {
  category: "Runtime & Operations",
  description:
    "The open pauses of the application (an @ExternalTask or a @ToolApproval waits for a person, a system or a channel): listed (list), answered (answer), moved to other assignees, another channel or target (reassign) or given a new deadline (timeout). The pause id is the right to answer it: list shows pauseKey, a correlation that answers nothing, and the id only with --include-pause-ids. A change of who or when needs --dry-run (shows the open pause, changes nothing) or --yes; an answer is the answer agboss run gives when it resumes a pause, and needs neither.",
  summary:
    "the open pauses: list them (list), answer one (answer), move one to other assignees, a channel or a target (reassign), or change its deadline (timeout)",
  usage: "agboss pauses <list|answer|reassign|timeout> [options]",
  positionals: "list | answer <pauseId> | reassign <pauseId> | timeout <pauseId>",
  options: [],
  subcommands: {
    list: {
      category: "Runtime & Operations",
      summary:
        "the pauses of a tenant (or of every tenant), a page at a time: key, status, target, channel, assignees and deadline; their ids only with --include-pause-ids",
      usage:
        "agboss pauses list [--status <s>] [--target <name>] [--channel <name>] [--assignee <id>] [--external-ref <ref>] [--expiring-before <date>] [--include-pause-ids] [--tenant <id> | --all-tenants] [--limit N] [--cursor <c>] [--profile <list>] [--application <path>]",
      options: [
        text("status", `<${STATUSES.join("|")}>`, "only pauses in this status (default pending)", {
          choices: STATUSES,
        }),
        text("target", "<name>", "only pauses waiting under this pause target, by its name"),
        text("channel", "<name>", "only pauses asked through this channel, by its name"),
        text("assignee", "<id>", "only pauses assigned to this one"),
        text("external-ref", "<ref>", "only the pause that carries this external reference"),
        text(
          "expiring-before",
          "<date>",
          "only pauses whose deadline is before this ISO 8601 date or time",
        ),
        flag(
          "include-pause-ids",
          "show each pause's id: the right to answer it, so only where the caller may answer",
        ),
        TENANT,
        ALL_TENANTS,
        text("limit", "N", "the most pauses one page holds (1 to 1000)", { default: "100" }),
        text("cursor", "<c>", "where to continue: the next cursor of the page before"),
        ...OPERATOR_REMOTE,
      ],
      description:
        "Lists the pauses of the tenant (the default tenant when none is named) or of every tenant, oldest made first, a page at a time. Each shows its pauseKey (a correlation: it answers nothing), kind, respondent, step, target, channel, assignees, deadline and thread; the pauseId only with --include-pause-ids (the id of a pause is the right to answer it). With --json the result carries items and nextCursor: pass it back as --cursor. Reads the stores `agboss run` wrote (.agboss/cli.sqlite unless --ephemeral), so a pause `agboss run` left is listed at once.",
      examples: [
        { command: "agboss pauses list --json" },
        {
          command: "agboss pauses list --include-pause-ids --assignee on-duty-1 --json",
          description: "the open pauses of one assignee, with the ids that answer them",
        },
        { command: "agboss pauses list --all-tenants --status cancelled --limit 50 --json" },
      ],
      layer: "operations",
      cost: "free",
      network: "optional",
      mutates: "read-only",
      interactive: "headless",
      exitCodes: [EXIT.ok, EXIT.usage, EXIT.language],
      seeAlso: ["agboss pauses answer", "agboss run --pause"],
    },
    answer: {
      category: "Runtime & Operations",
      summary:
        "answer an open pause with a typed decision (--decision) or a reply (--reply): the execution continues, exactly as agboss run does when it resumes a pause",
      usage:
        "agboss pauses answer <pauseId> (--decision <json> | --reply <text>) [--answered-by <actor> [--org <orgId>] [--any-assignee] | --owner <ownerId>] [--tenant <id>] [--profile <list>] [--application <path>]",
      positionals: "<pauseId>",
      options: [
        text("decision", "<json>", "the typed answer, as JSON"),
        text("reply", "<text>", "a free-text reply, read by the target's @ChannelInterpreter"),
        ...CALLER,
        TENANT,
        ...OPERATOR_REMOTE,
      ],
      description:
        "Answers the pause and continues its execution, which may spend (a model call) and may pause again (the result then lists the new pending pauses with their resume commands). Needs no confirmation: it is the answer agboss run gives when it resumes a pause, with the same checks, outputs and exit codes. An owner's pause is answered with --owner <ownerId>, a channel's with --answered-by <actor>.",
      examples: [
        {
          command:
            "agboss pauses answer pause-7f3a --decision '{\"approved\":true}' --owner alice --json",
        },
        {
          command:
            'agboss pauses answer pause-7f3a --reply "yes, refund it" --answered-by ops-1 --json',
        },
      ],
      layer: "runtime",
      cost: "llm",
      network: "optional",
      mutates: "writes-state",
      interactive: "headless",
      exitCodes: [
        EXIT.ok,
        EXIT.usage,
        EXIT.language,
        {
          code: 4,
          meaning:
            "conflict: run.pause-closed (answered, cancelled or expired), pause.externally-paused or execution.held (not continued)",
        },
        EXIT.outcomeUnknown,
      ],
      seeAlso: ["agboss pauses list", "agboss run --pause"],
    },
    ...PAUSE_CHANGE_COMMANDS,
  },
};
