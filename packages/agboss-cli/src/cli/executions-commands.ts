/** `agboss executions list | get | audit | outbound | pending-outbound | settle-outbound | feedback | export | stats` (#1624): the kept executions, one command of subcommands. */
import { ExecutionHistoryStatus } from "@agboss/core";
import type { CommandSpec, LeafCommandSpec } from "./command-spec.js";
import { APPLICATION, flag, PROFILE, text } from "./options.js";
import { ALL_TENANTS, OPERATOR_REMOTE, REMOTE_OPTIONS, TENANT } from "./operator-options.js";
import { EXECUTIONS_FORK_COMMAND } from "./executions-fork-command.js";
import { EXECUTIONS_WRITE_COMMANDS, READ_EXITS } from "./executions-write-commands.js";

const STATUSES: readonly string[] = Object.values(ExecutionHistoryStatus);

const reads = (
  spec: Omit<
    LeafCommandSpec,
    "category" | "layer" | "cost" | "network" | "interactive" | "mutates" | "exitCodes"
  >,
): LeafCommandSpec => ({
  category: "Runtime & Operations",
  layer: "operations",
  cost: "free",
  network: "optional",
  mutates: "read-only",
  interactive: "headless",
  exitCodes: READ_EXITS,
  ...spec,
});

export const EXECUTIONS_COMMAND: CommandSpec = {
  category: "Runtime & Operations",
  description:
    "The root executions the application kept (its @Application({ retention: { executionRecords } }) history): listed a page at a time (list, compact headers unless --full), read whole (get, or to a file with --output), their audit log of lease take-overs (audit), the calls that left the system (outbound, pending-outbound), an operator's word on one of unknown outcome (settle-outbound), a person's feedback appended (feedback), run again from one of their steps (fork), and exported as masked JSON Lines (export) or summarised as expected cost and latency (stats). Reads the stores agboss run wrote (.agboss/cli.sqlite unless --ephemeral).",
  summary:
    "the kept executions: list (list), read (get), their audit log (audit) and outbound calls (outbound, pending-outbound, settle-outbound), feedback (feedback), a fork from a step (fork), export (export) and expected cost and latency (stats)",
  usage:
    "agboss executions <list|get|audit|outbound|pending-outbound|settle-outbound|feedback|fork|export|stats> [options]",
  positionals:
    "list | get <executionId> | audit <executionId> | outbound <executionId> | pending-outbound | settle-outbound <id> | feedback <executionId> | fork <executionId> | export | stats",
  options: [],
  subcommands: {
    list: reads({
      summary:
        "a page of the kept executions, oldest start first: compact headers (--full: the whole records)",
      usage:
        "agboss executions list [--workflow <name>] [--status <s>] [--started-after <date>] [--started-before <date>] [--tenant <id> | --all-tenants] [--limit N] [--cursor <c>] [--full] [--profile <list>] [--application <path>]",
      options: [
        text("workflow", "<name>", "only the executions of this workflow"),
        text("status", `<${STATUSES.join("|")}>`, "only those with this status", {
          choices: STATUSES,
        }),
        text(
          "started-after",
          "<date>",
          "only those started at or after this ISO 8601 date or time",
        ),
        text("started-before", "<date>", "only those started before this ISO 8601 date or time"),
        TENANT,
        ALL_TENANTS,
        text("limit", "N", "the most executions one page holds (1 to 1000)", { default: "100" }),
        text("cursor", "<c>", "where to continue: the next cursor of the page before"),
        flag(
          "full",
          "the whole records (steps, input, output) instead of compact headers: it can fill a context window",
        ),
        ...OPERATOR_REMOTE,
      ],
      description:
        "Each compact item carries the execution and thread ids, the workflow and its version, the start and finish, the status, when it started and ended, what it spent (usd, tokens, active milliseconds), how many feedback entries and which anomaly codes it has; never a step or a message. --full gives the ExecutionHistoryRecord of each. With --json the result carries items and nextCursor: pass it back as --cursor.",
      examples: [
        { command: "agboss executions list --all-tenants --json" },
        {
          command:
            "agboss executions list --workflow checkout-workflow --status failed --limit 20 --json",
        },
        {
          command: "agboss executions list --full --limit 5 --json",
          description: "whole records: only a few at a time",
        },
      ],
      seeAlso: ["agboss executions get", "agboss executions export"],
    }),
    get: reads({
      summary:
        "one kept execution, whole: its steps, input, output and feedback; --output writes it to a file and prints only where",
      usage:
        "agboss executions get <executionId> [--output <file>] [--tenant <id>] [--profile <list>] [--application <path>]",
      positionals: "<executionId>",
      options: [
        text("output", "<file>", "write the record here (JSON) and print only { output, bytes }", {
          writes: true,
        }),
        TENANT,
        ...OPERATOR_REMOTE,
      ],
      description:
        "The root execution's ExecutionHistoryRecord. A trace can be large: --output <file> writes it to disk and the command prints { output, bytes }, as agboss describe --output does. An execution nobody kept under this id is records.not-found (exit 3).",
      examples: [
        { command: "agboss executions get 7f3a9c --output .agboss/exec.json --json" },
        { command: "agboss executions get 7f3a9c --tenant acme --json" },
      ],
      seeAlso: ["agboss executions list", "agboss executions audit"],
    }),
    audit: reads({
      summary:
        "the audit log of one execution tree, oldest first: who took its lease over and which step stopped for it",
      usage:
        "agboss executions audit <executionId> [--tenant <id>] [--profile <list>] [--application <path>]",
      positionals: "<executionId>",
      options: [TENANT, ...OPERATOR_REMOTE],
      description:
        "The rows of the execution's tree in the audit log (#501), masked like observer events and kept as long as retention.auditLog says. Another tenant's tree has none. It holds no actor id and no free text.",
      examples: [{ command: "agboss executions audit 7f3a9c --json" }],
      seeAlso: ["agboss executions get", "agboss executions outbound"],
    }),
    outbound: reads({
      summary:
        "every call that left the system from one execution tree, in the order recorded, with its state",
      usage:
        "agboss executions outbound <executionId> [--tenant <id>] [--profile <list>] [--application <path>]",
      positionals: "<executionId>",
      options: [TENANT, ...OPERATOR_REMOTE],
      description:
        "The intents of the outbound call ledger of the tree (#505), requests masked: what a payment or a mail attempted, and whether it is done, pending or ambiguous.",
      examples: [{ command: "agboss executions outbound 7f3a9c --json" }],
      seeAlso: ["agboss executions pending-outbound", "agboss executions audit"],
    }),
    watch: reads({
      summary:
        "tail an execution's live stream: its text, steps, tool calls, pauses, lease take-overs and its end, from any cursor",
      usage:
        "agboss executions watch <executionId> [--tenant <id>] [--after <seq>] [--no-follow] [--json] [--profile <list>] [--application <path>]",
      positionals: "<executionId>",
      options: [
        TENANT,
        text(
          "after",
          "<seq>",
          "yield the events after this sequence (default 0: the whole buffer)",
        ),
        flag("no-follow", "print what is buffered and return, without waiting for the end"),
        APPLICATION,
        PROFILE,
        ...REMOTE_OPTIONS,
      ],
      description:
        "Tails the stream of one execution (#1613) from the application's execution stream store — running, paused or ended, on whatever instance runs it. Text mode shows the timeline and the streamed text (a retraction is marked; terminal controls a model or a tool said are shown escaped, never written); under --json one event per line (NDJSON) and the command's envelope as the last line. Ends when the execution ends, or after the buffered events with --no-follow. It needs an application that records its streams (@Application({ retention: { executionStream } })): execution.unknown-execution and execution.erased are its refusals.",
      examples: [
        {
          command: "agboss executions watch 4f1c2e9a --tenant acme --after 5 --json",
          description: "resume a stream after sequence 5, one event per line",
        },
      ],
      seeAlso: ["agboss executions get", "agboss executions audit"],
    }),
    "pending-outbound": reads({
      summary:
        "a page of the tenant's outbound calls left pending: what waits for reconciliation or for an operator",
      usage:
        "agboss executions pending-outbound [--tenant <id>] [--limit N] [--after <cursor>] [--profile <list>] [--application <path>]",
      options: [
        TENANT,
        text("limit", "N", "the most calls one page holds (1 to 1000)", { default: "100" }),
        text("after", "<cursor>", "where to continue: the next of the page before"),
        ...OPERATOR_REMOTE,
      ],
      description:
        "A page of the calls whose outcome is not known (#505, #825), in the order recorded. With --json the result carries calls and next: pass it back as --after.",
      examples: [{ command: "agboss executions pending-outbound --tenant acme --json" }],
      seeAlso: ["agboss executions outbound"],
    }),
    fork: EXECUTIONS_FORK_COMMAND,
    ...EXECUTIONS_WRITE_COMMANDS,
  },
};
