/** `agboss threads cancel | stop | pause | unpause | history` (#1624): an operator's calls on a thread, one command of subcommands. */
import { InterruptMode } from "@agboss/core";
import type { CommandSpec, ExitCodeDoc } from "./command-spec.js";
import { EXIT } from "./command-spec.js";
import { flag, text, type OptionSpec } from "./options.js";
import { ACTOR, OPERATOR_REMOTE, ORG, TENANT, YES } from "./operator-options.js";

const MODES: readonly string[] = Object.values(InterruptMode);

/** Whose thread, and who asks: the owner, or an audited operator who may reach any owner's. */
const CALLER: readonly OptionSpec[] = [
  text("owner", "<ownerId>", "the thread's owner (the access key of a thread that has one)"),
  ACTOR,
  ORG,
  flag(
    "any-owner",
    "reach the thread whatever its owner is: needs --actor <id>, excludes --owner (an audited operator's override)",
  ),
  text(
    "reason",
    "<text>",
    "why, as the thread's status history keeps it (PII-masked; free text, never a key)",
  ),
  TENANT,
];

const MODE: OptionSpec = text(
  "mode",
  `<${MODES.join("|")}>`,
  "how the step in flight is treated: after-step (default) lets it finish, immediate aborts it",
  { choices: MODES },
);

const CONFIRM: readonly OptionSpec[] = [
  flag("dry-run", "say what the call would reach (running, paused, none) and write nothing"),
  YES,
];

const conflict = (...codes: string[]): ExitCodeDoc => ({
  code: 4,
  meaning: `conflict: ${codes.join(", ")} (nothing changed)`,
});

export const THREADS_COMMAND: CommandSpec = {
  category: "Runtime & Operations",
  description:
    "An operator's calls on a thread of the application: cancel (aborts it and runs its undo), stop (halts it where it stands, nothing is undone), pause (freezes it) and unpause (lifts the freeze), and history (the status changes of the thread). A thread with an owner is reached with --owner <ownerId>, or by an audited operator with --actor <id> --any-owner: the actor, never the owner, is named in the history (#1471 anonymises it with agboss erase actor). cancel and stop cannot be taken back, so they need --dry-run (what they would reach, nothing written) or --yes; pause and unpause are reversible and need neither.",
  summary:
    "an operator's calls on a thread: cancel it (cancel), halt it (stop), freeze it (pause) and lift the freeze (unpause), or read its status history (history)",
  usage: "agboss threads <cancel|stop|pause|unpause|history> <threadId> [options]",
  positionals: "cancel | stop | pause | unpause | history <threadId>",
  options: [],
  subcommands: {
    cancel: {
      category: "Runtime & Operations",
      summary:
        "cancel the thread: a running execution is aborted, a paused one dropped and its pauses withdrawn, and what it did undoably is undone",
      usage:
        "agboss threads cancel <threadId> (--dry-run | --yes) [--owner <ownerId> | --actor <id> [--org <orgId>] --any-owner] [--reason <text>] [--tenant <id>] [--profile <list>] [--application <path>]",
      positionals: "<threadId>",
      options: [...CALLER, ...CONFIRM, ...OPERATOR_REMOTE],
      description:
        "Cancels the thread's execution and runs the saga's undo (compensateWith) of what it did: a payment is refunded. It cannot be taken back, so it needs --dry-run (reports { dryRun, threadId, tenantId, wouldAffect: running | paused | none } and writes nothing) or --yes. The result is { cancelled }: false when the thread had neither a running nor a paused execution.",
      examples: [
        {
          command: "agboss threads cancel thread-42 --dry-run --json",
          description: "what the cancel would reach",
        },
        {
          command:
            "agboss threads cancel thread-42 --actor sre-oncall --any-owner --reason runaway --yes --json",
        },
      ],
      layer: "operations",
      cost: "free",
      network: "optional",
      mutates: "writes-external",
      interactive: "headless",
      exitCodes: [
        EXIT.ok,
        EXIT.usage,
        EXIT.language,
        {
          code: 4,
          meaning:
            "conflict: erasure.in-progress (nothing changed), or thread.cancel-failed (an undo failed: the other undos ran, the execution is not cancelled)",
        },
        EXIT.outcomeUnknown,
      ],
      seeAlso: ["agboss threads stop", "agboss threads history"],
    },
    stop: {
      category: "Runtime & Operations",
      summary:
        "halt the thread where it stands: what it did is kept, nothing is undone, and its caller's execute resolves stopped",
      usage:
        "agboss threads stop <threadId> (--dry-run | --yes) [--mode <after-step|immediate>] [--owner <ownerId> | --actor <id> [--org <orgId>] --any-owner] [--reason <text>] [--tenant <id>] [--profile <list>] [--application <path>]",
      positionals: "<threadId>",
      options: [...CALLER, MODE, ...CONFIRM, ...OPERATOR_REMOTE],
      description:
        "Halts the thread's execution for good: a running one after its step in flight (--mode immediate: at once), a paused one at once. Nothing is undone. It needs --dry-run (reports what it would reach, writes nothing) or --yes. The result is { state }: stopped, stopping (the holder is winding down) or not-running.",
      examples: [
        { command: "agboss threads stop thread-42 --dry-run --json" },
        {
          command:
            "agboss threads stop thread-42 --any-owner --actor sre-oncall --org ops --mode immediate --yes --json",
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
        EXIT.language,
        conflict("thread.refused (it ended, is held, erased or blocked by an erasure)"),
        EXIT.outcomeUnknown,
      ],
      seeAlso: ["agboss threads cancel", "agboss threads history"],
    },
    pause: {
      category: "Runtime & Operations",
      summary:
        "freeze the thread: a running execution parks at its step boundary (--mode immediate: at once) until it is unpaused",
      usage:
        "agboss threads pause <threadId> [--mode <after-step|immediate>] [--owner <ownerId> | --actor <id> [--org <orgId>] --any-owner] [--reason <text>] [--tenant <id>] [--profile <list>] [--application <path>]",
      positionals: "<threadId>",
      options: [...CALLER, MODE, ...OPERATOR_REMOTE],
      description:
        "Freezes the thread's execution; nothing is lost and agboss threads unpause continues it. Reversible, so it needs no confirmation. The result is { state }: paused, pausing (it parks at its step boundary) or not-running.",
      examples: [
        { command: "agboss threads pause thread-42 --reason investigating --json" },
        {
          command:
            "agboss threads pause thread-42 --actor sre-oncall --any-owner --mode immediate --json",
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
        EXIT.language,
        conflict("thread.already-terminal"),
        EXIT.outcomeUnknown,
      ],
      seeAlso: ["agboss threads unpause", "agboss threads history"],
    },
    unpause: {
      category: "Runtime & Operations",
      summary:
        "lift the freeze of agboss threads pause: the execution continues from its last checkpoint",
      usage:
        "agboss threads unpause <threadId> [--owner <ownerId> | --actor <id> [--org <orgId>] --any-owner] [--reason <text>] [--tenant <id>] [--profile <list>] [--application <path>]",
      positionals: "<threadId>",
      options: [...CALLER, ...OPERATOR_REMOTE],
      description:
        "Lifts the freeze and continues the execution, which may call a model and spend, and may pause again at a business pause (the result then says it is paused). Reversible, so it needs no confirmation. A thread that is not frozen from outside is pause.not-paused.",
      examples: [{ command: "agboss threads unpause thread-42 --owner alice --json" }],
      layer: "runtime",
      cost: "llm",
      network: "optional",
      mutates: "writes-state",
      interactive: "headless",
      exitCodes: [
        EXIT.ok,
        EXIT.usage,
        EXIT.language,
        conflict("pause.not-paused", "thread.already-terminal"),
        EXIT.outcomeUnknown,
      ],
      seeAlso: ["agboss threads pause", "agboss threads history"],
    },
    history: {
      category: "Runtime & Operations",
      summary:
        "the thread's status history, oldest change first: status, trigger, reason and the actor an operator's call named",
      usage:
        "agboss threads history <threadId> [--tenant <id>] [--profile <list>] [--application <path>]",
      positionals: "<threadId>",
      options: [TENANT, ...OPERATOR_REMOTE],
      description:
        "One row per change of the thread's status (running, paused, stopping, cancelled, finished, …) with its trigger, the operator's reason and actor when a command gave them. An actor erased by agboss erase actor reads as its pseudonym (anon:…). Empty for an unknown thread, another tenant's thread, or one whose workflow keeps no history once it ended.",
      examples: [{ command: "agboss threads history thread-42 --json" }],
      layer: "operations",
      cost: "free",
      network: "optional",
      mutates: "read-only",
      interactive: "headless",
      exitCodes: [EXIT.ok, EXIT.usage, EXIT.language],
      seeAlso: ["agboss erase actor", "agboss threads stop"],
    },
  },
};
