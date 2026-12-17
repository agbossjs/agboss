/** `agboss pauses list | answer | reassign | timeout` (#1624): the open pauses of the application, one command of subcommands. */
import { PauseStatus } from "@agboss/core";
import type { CommandSpec } from "./command-spec.js";
import { EXIT } from "./command-spec.js";
import { flag, text, type OptionSpec } from "./options.js";
import { ALL_TENANTS, OPERATOR_BASE, ORG, TENANT, YES } from "./operator-options.js";

const STATUSES: readonly string[] = Object.values(PauseStatus);

/** Who answers or moves a pause: the owner of its thread, or an actor of a channel. */
const CALLER: readonly OptionSpec[] = [
  text("owner", "<ownerId>", "the thread's owner, who answers an owner's pause"),
  text(
    "answered-by",
    "<actor>",
    'who answers a channel\'s pause: an id, or {"id":"…","orgId":"…"} JSON',
  ),
  ORG,
];

const CONFIRM: readonly OptionSpec[] = [
  flag("dry-run", "show the open pause and what would change, change nothing"),
  YES,
];

const CHANGE_EXITS = [
  EXIT.ok,
  EXIT.usage,
  EXIT.language,
  {
    code: 4,
    meaning:
      "conflict: pause.closed (answered, cancelled or expired), pause.escalation-limit-exceeded, pause.update-contended (nothing changed: retry is safe)",
  },
] as const;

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
        ...OPERATOR_BASE,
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
        "agboss pauses answer <pauseId> (--decision <json> | --reply <text>) [--answered-by <actor> [--org <orgId>] | --owner <ownerId>] [--tenant <id>] [--profile <list>] [--application <path>]",
      positionals: "<pauseId>",
      options: [
        text("decision", "<json>", "the typed answer, as JSON"),
        text("reply", "<text>", "a free-text reply, read by the target's @ChannelInterpreter"),
        ...CALLER,
        TENANT,
        ...OPERATOR_BASE,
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
      ],
      seeAlso: ["agboss pauses list", "agboss run --pause"],
    },
    reassign: {
      category: "Runtime & Operations",
      summary:
        "move an open pause to other assignees, another channel or another target, by name; its chain of custody keeps who, when and why",
      usage:
        "agboss pauses reassign <pauseId> [--assignee <id>…] [--release] [--target <name>] [--channel <name>] [--timeout <duration>] [--reason <text>] (--dry-run | --yes) [--answered-by <actor> | --owner <ownerId>] [--tenant <id>] [--profile <list>] [--application <path>]",
      positionals: "<pauseId>",
      options: [
        text(
          "assignee",
          "<id>",
          "who the pause is for now: an assignee of the channel; repeat for several",
          {
            multiple: true,
          },
        ),
        flag("release", "release the pause back to nobody in particular (instead of --assignee)"),
        text("target", "<name>", "the pause target it waits under from now on, by its name"),
        text("channel", "<name>", "the channel that carries it from now on, by its name"),
        text(
          "timeout",
          "<duration>",
          "how long it waits from now: 30s 15m 4h 2d, or 30wm 8wh 2wd (working time)",
        ),
        text(
          "reason",
          "<text>",
          "why, as the chain of custody keeps it (PII-masked, at most 500 characters)",
        ),
        ...CALLER,
        ...CONFIRM,
        TENANT,
        ...OPERATOR_BASE,
      ],
      description:
        "Moves the pause: the same channel asked again with a new pause id, or another target or channel (a new pause; the old id answers nothing). The new id goes to the channel only: the result carries the pauseKey. Needs --dry-run (shows the open pause and the change, runs no permission hook, changes nothing) or --yes: a move writes the pause and asks a channel, which nobody can take back.",
      examples: [
        {
          command:
            "agboss pauses reassign pause-7f3a --assignee deputy-3 --reason leave --dry-run --json",
          description: "the open pause as it is, and what would change",
        },
        {
          command:
            "agboss pauses reassign pause-7f3a --target tier-two-external-task --channel tier-two-sap-channel --assignee tier-two-lead --timeout 4h --answered-by ops-1 --yes --json",
        },
      ],
      layer: "operations",
      cost: "free",
      network: "optional",
      mutates: "writes-external",
      interactive: "headless",
      exitCodes: CHANGE_EXITS,
      seeAlso: ["agboss pauses timeout", "agboss pauses list"],
    },
    timeout: {
      category: "Runtime & Operations",
      summary: "give an open pause a new deadline (--timeout) or take its deadline away (--clear)",
      usage:
        "agboss pauses timeout <pauseId> (--timeout <duration> | --clear) [--reason <text>] (--dry-run | --yes) [--answered-by <actor> | --owner <ownerId>] [--tenant <id>] [--profile <list>] [--application <path>]",
      positionals: "<pauseId>",
      options: [
        text(
          "timeout",
          "<duration>",
          "how long from now the pause waits: 30s 15m 4h 2d, or 30wm 8wh 2wd (working time)",
        ),
        flag(
          "clear",
          "take the deadline away: the pause waits until it is answered, cancelled or reassigned",
        ),
        text(
          "reason",
          "<text>",
          "why, as the chain of custody keeps it (PII-masked, at most 500 characters)",
        ),
        ...CALLER,
        ...CONFIRM,
        TENANT,
        ...OPERATOR_BASE,
      ],
      description:
        "The pause's new deadline is now plus the duration, later or earlier than the current one, never past the run's or a quorum's deadline nor the chain's maxTotalTimeout; --clear removes it. The result carries the deadline before and after. Needs --dry-run (shows the open pause and the change) or --yes.",
      examples: [
        {
          command: "agboss pauses timeout pause-7f3a --timeout 2h --dry-run --json",
          description: "the open pause as it is, and the change",
        },
        { command: "agboss pauses timeout pause-7f3a --timeout 8wh --owner alice --yes --json" },
        { command: "agboss pauses timeout pause-7f3a --clear --owner alice --yes --json" },
      ],
      layer: "operations",
      cost: "free",
      network: "optional",
      mutates: "writes-external",
      interactive: "headless",
      exitCodes: CHANGE_EXITS,
      seeAlso: ["agboss pauses reassign", "agboss pauses list"],
    },
  },
};
