/** `agboss executions feedback | export | stats` (#1624): the kept executions appended to, written out and summarised. */
import type { ExitCodeDoc, LeafCommandSpec } from "./command-spec.js";
import { EXIT } from "./command-spec.js";
import { APPLICATION, flag, PROFILE_OPTIONS, text, type OptionSpec } from "./options.js";
import { ACTOR, OPERATOR_REMOTE, ORG, REMOTE_OPTIONS, TENANT } from "./operator-options.js";

/** What a read of the kept executions exits with: records the application does not keep are a language problem (#401). */
export const READ_EXITS: readonly [ExitCodeDoc, ...ExitCodeDoc[]] = [
  EXIT.ok,
  EXIT.usage,
  {
    code: 3,
    meaning:
      "records.not-kept (the application keeps no execution records: set @Application({ retention: { executionRecords } })) or records.not-found",
  },
];

/** Whose records `export` and `stats` read: a tenant's, or every tenant's. */
const RECORDS_SCOPE: readonly OptionSpec[] = [
  APPLICATION,
  text("tenant", "<id>", "the tenant whose records to read"),
  flag("all-tenants", "every tenant's records (instead of --tenant)"),
];

const EXPORT_OPTIONS: readonly OptionSpec[] = [
  ...RECORDS_SCOPE,
  text("out", "<file.jsonl>", "where to write the records, one per line (required)"),
  text("since", "<date>", "records started at or after this ISO 8601 date or time"),
  text("until", "<date>", "records started before this ISO 8601 date or time"),
  flag("include-running", "also the header rows of executions still running (left out by default)"),
  ...PROFILE_OPTIONS,
  ...REMOTE_OPTIONS,
];

const STATS_OPTIONS: readonly OptionSpec[] = [
  ...RECORDS_SCOPE,
  text("window", "<duration>", "how far back the executions ended (default 7d)"),
  text("max-samples", "<n>", "the latest n finished executions per start (default 1000)"),
  text(
    "build",
    "<current|id|all>",
    "this source's build (default), a build id, or every build (the figures say mixedBuilds)",
  ),
  text("output", "<file>", "write the stats file here (JSON) and print only where"),
  ...PROFILE_OPTIONS,
  ...REMOTE_OPTIONS,
];

export const EXECUTIONS_WRITE_COMMANDS: Readonly<Record<string, LeafCommandSpec>> = {
  feedback: {
    category: "Runtime & Operations",
    summary:
      "append a person's feedback to a kept execution: a score from -1 to 1, a kind, and optionally a comment, tags and an outcome",
    usage:
      "agboss executions feedback <executionId> --score <n> --kind <label> [--comment <text>] [--tag <t>…] [--outcome <label>] [--tenant <id>] [--profile <list>] [--application <path>]",
    positionals: "<executionId>",
    options: [
      text("score", "<-1..1>", "how good the execution was, from -1 (bad) to 1 (good)"),
      text(
        "kind",
        "<label>",
        "who gave it or how: letters, digits, dots, underscores and hyphens (thumbs, operator-review)",
      ),
      text(
        "comment",
        "<text>",
        "free text, at most 4000 characters, masked by the workflow's PII policy",
      ),
      text("tag", "<tag>", "a free-text tag (at most 20); repeat for several", {
        multiple: true,
      }),
      text("outcome", "<label>", "what came of it for the person, a label like --kind"),
      TENANT,
      ...OPERATOR_REMOTE,
    ],
    description:
      "Appends the entry to the execution's history row in one atomic step, while it runs, rests or has ended. Append-only: it changes nothing else. The result is { appended }: false when this tenant has no execution of that id (records.not-found, exit 3).",
    examples: [
      {
        command:
          'agboss executions feedback 7f3a9c --score 1 --kind operator-review --comment "clean resolution" --json',
      },
    ],
    layer: "operations",
    cost: "free",
    network: "optional",
    mutates: "writes-store",
    interactive: "headless",
    exitCodes: [...READ_EXITS, EXIT.outcomeUnknown],
    seeAlso: ["agboss executions get", "agboss eval mine-traces"],
  },
  "settle-outbound": {
    category: "Runtime & Operations",
    summary:
      "say what became of a call of unknown outcome, once it was looked up in the other system: executed or not-executed",
    usage:
      "agboss executions settle-outbound <id> --outcome <executed|not-executed> --reason <text> --actor <id> [--org <orgId>] [--result <json>] --yes [--tenant <id>] [--profile <list>] [--application <path>]",
    positionals: "<id>",
    options: [
      text(
        "outcome",
        "<executed|not-executed>",
        "what the other system says: it carried the call out, or it did not",
        { choices: ["executed", "not-executed"] },
      ),
      text("reason", "<text>", "why, at most 2000 characters: kept with the call, masked"),
      text(
        "result",
        "<json>",
        "what the other system answered (only with executed, at most 64 KB): kept masked, and given to the step",
      ),
      ACTOR,
      ORG,
      flag("yes", "settle it: required, because nobody can answer a prompt"),
      TENANT,
      ...OPERATOR_REMOTE,
    ],
    description:
      "The id is the idempotencyKey that pending-outbound shows. Settles only a pending call whose attempt can no longer be answered (its timeout has passed); one that ended first is outbound-call.not-pending (exit 4) and nothing changes. Asks and sends nothing. executed: the call is never sent again; without --result its step learns that there is none. not-executed: the step that made it fails. Neither starts an ended execution again.",
    examples: [
      {
        command:
          'agboss executions settle-outbound q1w2e3 --outcome executed --reason "found in the bank\'s books" --actor ada --yes --json',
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
          "outbound-call.not-pending (it ended first) or outbound-call.in-flight (its attempt may still be answered)",
      },
      EXIT.outcomeUnknown,
    ],
    seeAlso: ["agboss executions pending-outbound", "agboss executions outbound"],
  },
  export: {
    category: "Runtime & Operations",
    summary:
      "write the kept execution records of a tenant (or of every tenant) as masked JSON Lines, one record per line",
    usage:
      "agboss executions export (--tenant <id> | --all-tenants) --out <file.jsonl> [--since <date>] [--until <date>] [--include-running] [--profile <list>] [--application <path>]",
    options: EXPORT_OPTIONS,
    description:
      "The file is the output: the command prints how many records and where, never the records. A tenant is always named, or all of them explicitly; an application that keeps none (no retention.executionRecords) is records.not-kept.",
    examples: [
      { command: "agboss executions export --all-tenants --out exports/all.jsonl --json" },
      {
        command:
          "agboss executions export --tenant acme --since 2026-12-01 --out exports/acme.jsonl",
      },
    ],
    layer: "operations",
    cost: "free",
    network: "optional",
    mutates: "writes-repo",
    interactive: "headless",
    exitCodes: [EXIT.ok, EXIT.usage, EXIT.language],
    seeAlso: ["agboss eval mine-traces", "agboss hub show <path…>"],
  },
  stats: {
    category: "Runtime & Operations",
    summary:
      "the expected p50, p95 and p99 of each start's active time, output tokens and spend, from the Finished root executions",
    usage:
      "agboss executions stats (--tenant <id> | --all-tenants) [--window <7d>] [--max-samples <1000>] [--build current|<id>|all] [--output <file>] [--profile <list>] [--application <path>]",
    options: STATS_OPTIONS,
    description:
      "Reads the Finished root executions' tree summaries (#1550) and writes the expected p50, p95 and p99 (a percentile below 10, 20 and 100 samples is null, never extrapolated), partitioned by build and profile, with no tenant id, no execution id and no value of an execution.",
    examples: [
      {
        command: "agboss executions stats --all-tenants --output .agboss/stats.json --json",
        description: "the expected p50 / p95 / p99 of each start, for check --stats",
      },
    ],
    layer: "operations",
    cost: "free",
    network: "optional",
    mutates: "writes-repo",
    interactive: "headless",
    exitCodes: [EXIT.ok, EXIT.usage, EXIT.language],
    seeAlso: ["agboss check --stats <path>"],
  },
};
