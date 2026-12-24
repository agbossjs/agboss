/** `agboss steer` (#1529): an operator's directive to a thread's paused or running execution. */
import type { CommandSpec } from "./command-spec.js";
import { EXIT } from "./command-spec.js";
import { REMOTE_OPTIONS } from "./operator-option-specs.js";
import { APPLICATION, flag, PROFILE_OPTIONS, text } from "./options.js";

export const STEER_COMMAND: CommandSpec = {
  category: "Runtime & Operations",
  description:
    "Records an operator's directive on the thread's live execution — paused (agboss pause, a tool approval, an external task) or running, on any instance — for its next @Agent model call, or only for the agent --agent names: the agent reads it once as a trusted <system-reminder>, nothing earlier runs again and no checkpoint is touched. Who steered (--actor, --org) is kept in the thread's status history and the execution history, never shown to a model. A second directive replaces an unread first. --unpause lifts an operator's pause once the directive is durable. Refused with nothing written for an ended, cancelled, stopped, held or erased thread, one an erasure blocks, or another owner's.",
  summary:
    "tell a paused or running execution's next agent (or the one --agent names) what to do differently, attributed to --actor",
  usage:
    'agboss steer <threadId> "<instruction>" --actor <id> [--org <orgId>] [--agent <name>] [--tenant <id>] [--owner <id>] [--unpause] [--profile <list>] [--application <path>]',
  positionals: '<threadId> "<instruction>"',
  options: [
    text(
      "actor",
      "<id>",
      "who steers (required, but with --remote, where it is the token's): kept in the status and execution history, never shown to a model",
    ),
    text("org", "<orgId>", "the actor's organisation"),
    text(
      "agent",
      "<name>",
      "the @Agent the directive is for (its name); none: the next agent of the execution",
    ),
    text("tenant", "<id>", "the thread's tenant (default tenant when none is named)"),
    text("owner", "<id>", "the thread's owner, when it has one"),
    flag("unpause", "lift the thread's operator pause once the directive is recorded"),
    APPLICATION,
    ...PROFILE_OPTIONS,
    ...REMOTE_OPTIONS,
  ],
  examples: [
    {
      command: 'agboss steer thread-42 "Answer in bullet points" --actor ops-lead --unpause --json',
      description: "a paused execution continues and its next agent reads the directive",
    },
    {
      command:
        'agboss steer thread-42 "Only for research" --agent research-agent --actor ops-lead --tenant acme',
    },
  ],
  layer: "operations",
  cost: "free",
  network: "optional",
  mutates: "writes-store",
  interactive: "headless",
  exitCodes: [
    EXIT.ok,
    EXIT.usage,
    {
      code: 4,
      meaning:
        "conflict: the thread takes no directive — it ended, is being cancelled or stopped, is held or erased, an erasure blocks it, or it is another owner's",
    },
    EXIT.outcomeUnknown,
  ],
  seeAlso: ["agboss holds list", "agboss executions export"],
};
