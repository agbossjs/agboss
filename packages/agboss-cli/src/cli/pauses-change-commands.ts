/** `agboss pauses reassign` and `agboss pauses timeout` (#1624): the changes of who an open pause is for and how long it waits. */
import type { LeafCommandSpec } from "./command-spec.js";
import { EXIT } from "./command-spec.js";
import { flag, text, type OptionSpec } from "./options.js";
import { OPERATOR_REMOTE, ORG, TENANT, YES } from "./operator-options.js";

/** Who answers or moves a pause: the owner of its thread, or an actor of a channel. */
export const CALLER: readonly OptionSpec[] = [
  text("owner", "<ownerId>", "the thread's owner, who answers an owner's pause"),
  text(
    "answered-by",
    "<actor>",
    'who answers a channel\'s pause: an id, or {"id":"…","orgId":"…"} JSON',
  ),
  ORG,
  flag(
    "any-assignee",
    "act on a pause assigned to someone else, as the operator --answered-by names",
  ),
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
  EXIT.outcomeUnknown,
] as const;

export const PAUSE_CHANGE_COMMANDS: Readonly<Record<string, LeafCommandSpec>> = {
  reassign: {
    category: "Runtime & Operations",
    summary:
      "move an open pause to other assignees, another channel or another target, by name; its chain of custody keeps who, when and why",
    usage:
      "agboss pauses reassign <pauseId> [--assignee <id>…] [--assignee-group <id>…] [--release] [--any-org] [--target <name>] [--channel <name>] [--timeout <duration>] [--reason <text>] (--dry-run | --yes) [--answered-by <actor> [--any-assignee] | --owner <ownerId>] [--tenant <id>] [--profile <list>] [--application <path>]",
    positionals: "<pauseId>",
    options: [
      text(
        "assignee",
        "<id>",
        "who the pause is for now: a person, as the channel names them; repeat for several",
        {
          multiple: true,
        },
      ),
      text(
        "assignee-group",
        "<id>",
        "a group the pause is for now (a chat, a channel, a team): whoever its channel verified as a member may answer; repeat for several",
        {
          multiple: true,
        },
      ),
      flag(
        "release",
        "release the pause back to nobody in particular (instead of --assignee and --assignee-group)",
      ),
      flag(
        "any-org",
        "the pause is for no organisation in particular any more; without it the organisation it was assigned with stays with it",
      ),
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
      ...OPERATOR_REMOTE,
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
      "agboss pauses timeout <pauseId> (--timeout <duration> | --clear) [--reason <text>] (--dry-run | --yes) [--answered-by <actor> [--any-assignee] | --owner <ownerId>] [--tenant <id>] [--profile <list>] [--application <path>]",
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
      ...OPERATOR_REMOTE,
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
};
