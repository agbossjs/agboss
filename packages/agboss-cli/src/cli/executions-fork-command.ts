/** `agboss executions fork` (#1621): what the command says of itself. */
import { EXIT, type LeafCommandSpec } from "./command-spec.js";
import { ACTOR, OPERATOR_BASE, ORG, REMOTE_OPTIONS } from "./operator-option-specs.js";
import { flag, text } from "./options.js";

const repeatable = { multiple: true } as const;

export const EXECUTIONS_FORK_COMMAND: LeafCommandSpec = {
  category: "Runtime & Operations",
  summary:
    "run a kept, paused or exported execution again from one of its steps, with another prompt or model: a dry run unless --live-effects",
  usage:
    "agboss executions fork <executionId> --from-step <nodeId[:visit]> [--records <export.jsonl> | --remote <url>] [--prompt <agent=text>...] [--prompt-file <agent=file>...] [--model <component=[provider:]model>...] [--mock-tool <name=json|@file>...] [--mock-action <name=json|@file>...] [--mock-a2a <agent[.op]=json|@file>...] [--mock-mcp <server__tool=json|@file>...] [--replay-reads | --freeze-boundaries] [--auto-approve] [--strict-dry-run] [--live-effects [--confirm-surrogate-live] --ack-effects <id,...|none>] [--surrogate-pii] [--max-spend <usd>] [--max-tokens <n>] [--report <file.json>] [--tenant <id|json>] [--execution <json>] [--owner <ownerId> | --actor <id> [--org <orgId>] --any-owner] [--ephemeral] [--profile <list>] [--application <path>]",
  positionals: "<executionId>",
  options: [
    text(
      "from-step",
      "<nodeId[:visit]>",
      "the step the fork starts at; the visit is needed when it ran more than once",
    ),
    text(
      "records",
      "<export.jsonl>",
      "an export with the execution and its thread's earlier ones, for one the application no longer keeps; with --live-effects each line needs the application's seal",
    ),
    text("prompt", "<agent=text>", "another prompt for an agent (repeatable)", repeatable),
    text("prompt-file", "<agent=file>", "the same from a file (repeatable)", repeatable),
    text(
      "model",
      "<component=[provider:]model>",
      "another model for an agent, router, judge, guardrail or arbiter (repeatable)",
      repeatable,
    ),
    text("mock-tool", "<name=json|@file>", "the answer of a tool (repeatable)", repeatable),
    text("mock-action", "<name=json|@file>", "the answer of an action (repeatable)", repeatable),
    text(
      "mock-a2a",
      "<agent[.op]=json|@file>",
      "the answer of an A2A agent (repeatable)",
      repeatable,
    ),
    text(
      "mock-mcp",
      "<server__tool=json|@file>",
      "the answer of an MCP server's tool (repeatable)",
      repeatable,
    ),
    flag(
      "replay-reads",
      "a call with the very input of a kept one gets the kept answer; any other runs",
    ),
    flag(
      "freeze-boundaries",
      "only kept answers and mocks: any other call, and every request but a model's, ends the fork",
    ),
    flag("auto-approve", "answer every approval approved instead of pausing"),
    flag("strict-dry-run", "a write nothing answers ends the fork"),
    flag("live-effects", "make the writes, on a new execution and thread with keys of their own"),
    flag(
      "confirm-surrogate-live",
      "with --live-effects: allow running live on masked values replaced by surrogates (allowSurrogateLiveEffects: true)",
    ),
    flag(
      "surrogate-pii",
      "replace masked PII values with deterministic surrogates even on a live paused/held checkpoint (default on)",
    ),
    text(
      "ack-effects",
      "<id,...|none>",
      "with --live-effects: exactly the actions and tools the fork can reach that write (repeatable); without it the command lists them and exits 2",
      repeatable,
    ),
    text("max-spend", "<usd>", "end the fork once it has spent this much (exit 8)"),
    text("max-tokens", "<n>", "end the fork once it has used this many tokens (exit 8)"),
    text("report", "<file.json>", "also write the result here (JSON)"),
    text(
      "tenant",
      "<id|json>",
      "the source's tenant, or a JSON object of TenantContext fields: a live fork has no others",
    ),
    text(
      "execution",
      "<json>",
      "a JSON object of ExecutionContext fields: a live fork has no others, a dry run the source's",
    ),
    text("owner", "<ownerId>", "the owner of the source's thread, when it has one"),
    ACTOR,
    ORG,
    flag("any-owner", "with --actor: an audited operator's way to any owner's thread"),
    ...OPERATOR_BASE,
    ...REMOTE_OPTIONS,
  ],
  description:
    "Starts a new execution right before the step, on the state the source's earlier steps left; none of them runs again, and the source is never changed. By default a dry run: its reads and model calls are live and spend, none of its writes is made, and the result lists each. Masked values of the source are given as surrogates, also those of a paused execution (--surrogate-pii makes this explicit). With --remote <url> the source and its thread's earlier records are fetched from the control plane and the fork runs locally as a dry run (--records and --live-effects are refused). --live-effects makes the writes: a step of the source the fork reaches is done again unless a business key answers it, so without --ack-effects the command only lists what that is and exits 2; on masked/surrogated values it also requires --confirm-surrogate-live (fork.surrogate-live-refused). It is refused where the source does not prove that going on is safe: after an approval, a check or undone work, on a changed workflow, or on an export without the application's seal. Prompts, models, mocks and kept answers are a dry run's. The thread's owner is checked as for agboss run (--owner), whatever the record says.",
  examples: [
    {
      command: "agboss executions fork 7f3a9c --from-step writer-agent:2 --json",
      description: "the second visit of the writer again, as a dry run",
    },
    {
      command:
        "agboss executions fork 7f3a9c --from-step writer-agent:2 --prompt-file writer-agent=prompts/writer.md --replay-reads --max-spend 0.50 --json",
      description: "with another prompt, on the reads the source made",
    },
    {
      command:
        "agboss executions fork 7f3a9c --from-step writer-agent:2 --records exports/acme.jsonl --tenant acme --freeze-boundaries --json",
      description: "from an export, with no call but the models'",
    },
  ],
  layer: "operations",
  cost: "llm",
  network: "online",
  mutates: "writes-state",
  interactive: "headless",
  executesLocally: true,
  exitCodes: [
    EXIT.ok,
    EXIT.usage,
    {
      code: 3,
      meaning:
        "nothing to start from: records.not-found, fork.payload-compacted, fork.checkpoint-unreadable, fork.outdated-export or fork.invalid-record",
    },
    { code: 4, meaning: "fork.running-header: the source is still running" },
    { code: 8, meaning: "eval.budget-exceeded: --max-spend or --max-tokens stopped the fork" },
  ],
  seeAlso: ["agboss executions get", "agboss executions export", "agboss run --dry-run"],
};
