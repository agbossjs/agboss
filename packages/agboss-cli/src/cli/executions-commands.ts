/** `agboss executions` (#401, #1550, #1613): export, stats and watch. */
import type { CommandSpec } from "./command-spec.js";
import { EXIT } from "./command-spec.js";
import { APPLICATION, flag, PROFILE_OPTIONS, text } from "./options.js";

export const EXECUTIONS_COMMAND: CommandSpec = {
  category: "Runtime & Operations",
  summary:
    "export the application's kept execution records as JSON Lines (masked), their expected cost and latency, or watch an execution's live stream",
  description:
    "export writes the kept execution records of a tenant (or of every tenant) to a JSON Lines file, one record per line, masked; the file is the output: the command prints how many records and where, never the records. stats (#1550) reads the Finished root executions' tree summaries and writes the expected p50, p95 and p99 of each start's active time, output tokens and spend (a percentile below 10, 20 and 100 samples is null, never extrapolated), partitioned by build and profile, with no tenant id, no execution id and no value of an execution. watch <executionId> (#1613) tails the stream of an execution — running, paused or ended, on whatever instance runs it — from the application's stream store, in human format or, under --json, one JSON event per line; it needs an application that records its streams (@Application({ retention: { executionStream } })). It ends when the execution ends, or after the buffered events with --no-follow.",
  usage:
    "agboss executions <export|stats|watch> [<executionId> (watch)] (--tenant <id> | --all-tenants) [--after <seq> (watch)] [--no-follow (watch)] [--out <file.jsonl> (export, required)] [--since <date>] [--until <date>] [--include-running] [--window <7d>] [--max-samples <1000>] [--build current|<id>|all] [--output <file>] [--profile <list>] [--application <path>]",
  positionals: "export | stats | watch <executionId>",
  options: [
    APPLICATION,
    text("tenant", "<id>", "the tenant whose records to export, or whose execution to watch"),
    flag("all-tenants", "every tenant's records (instead of --tenant)"),
    text(
      "out",
      "<file.jsonl>",
      "export: where to write the records, one per line (required for export)",
    ),
    text("window", "<duration>", "stats: how far back the executions ended (default 7d)"),
    text("max-samples", "<n>", "stats: the latest n finished executions per start (default 1000)"),
    text(
      "build",
      "<current|id|all>",
      "stats: this source's build (default), a build id, or every build (the figures say mixedBuilds)",
    ),
    text("output", "<file>", "stats: write the stats file here (JSON) and print only where"),
    text(
      "after",
      "<seq>",
      "watch: yield the events after this sequence (default 0: the whole buffer)",
    ),
    flag("no-follow", "watch: print what is buffered and return, without waiting for the end"),
    text("since", "<date>", "records started at or after this ISO 8601 date or time"),
    text("until", "<date>", "records started before this ISO 8601 date or time"),
    flag(
      "include-running",
      "also the header rows of executions still running (left out by default)",
    ),
    ...PROFILE_OPTIONS,
  ],
  examples: [
    {
      command: "agboss executions watch 4f1c2e9a --tenant acme --after 5 --json",
      description: "resume a stream after sequence 5, one event per line",
    },
    { command: "agboss executions export --all-tenants --out exports/all.jsonl --json" },
    {
      command: "agboss executions export --tenant acme --since 2026-12-01 --out exports/acme.jsonl",
    },
    {
      command: "agboss executions stats --all-tenants --output .agboss/stats.json",
      description: "the expected p50 / p95 / p99 of each start, for check --stats",
    },
  ],
  layer: "operations",
  cost: "free",
  network: "optional",
  mutates: "writes-repo",
  interactive: "headless",
  exitCodes: [EXIT.ok, EXIT.usage, EXIT.language],
  seeAlso: ["agboss eval mine-traces", "agboss hub show <path…>", "agboss check --stats <path>"],
};
