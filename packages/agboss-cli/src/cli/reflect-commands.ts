/** `agboss reflect summary | hotspots | anomalies | sample | score` (#1664): what the application's runs add up to, one command of subcommands. */
import type { CommandSpec } from "./command-spec.js";
import { EXIT } from "./command-spec.js";
import { OPERATOR_REMOTE, TENANT } from "./operator-options.js";
import { flag, text, type OptionSpec } from "./options.js";

/** The kinds of run a sample is kept of. */
export const SAMPLE_KINDS = [
  "judge-human-disagreement",
  "negative-feedback",
  "tool-approval-intervention",
  "incident-or-abandoned-pause",
  "tool-spin",
  "cycle-saturation",
] as const;

const WORKFLOW: OptionSpec = text("workflow", "<name>", "one workflow's runs");
const SINCE: OptionSpec = text(
  "since",
  "<ISO|duration>",
  "runs that ended since then: an ISO 8601 time, or how long ago (7d, 12h, 30m, 2w)",
  { default: "7d" },
);

const WINDOW: readonly OptionSpec[] = [
  text(
    "since",
    "<ISO|duration>",
    "runs that ended since then: an ISO 8601 time, or how long ago (7d, 12h, 30m, 2w); the hour, or day, of the counters it falls into counts whole",
    { default: "7d" },
  ),
  WORKFLOW,
  text("build", "<buildId>", "the runs of one build"),
  text(
    "experiment",
    "<experimentId>",
    "the runs of one online experiment; without it the ordinary traffic counts, an experiment's control included, but no variant's and no shadow run",
  ),
  TENANT,
  ...OPERATOR_REMOTE,
];

const READ = {
  category: "Runtime & Operations",
  layer: "operations",
  cost: "free",
  network: "optional",
  mutates: "read-only",
  interactive: "headless",
  exitCodes: [EXIT.ok, EXIT.usage, EXIT.language],
} as const;

export const REFLECT_COMMAND: CommandSpec = {
  category: "Runtime & Operations",
  description:
    "What the application's runs add up to, from the counters it records at no model cost and keeps after the runs' own records are gone (@Application({ reflection })): summary gives the totals, hotspots the places worth a look with what to discuss about each, anomalies the runs kept as samples, and sample one of them. Names, codes and numbers only: no input, no answer, no free text. These write nothing and call no model. score is the exception: it has the judges the application declares score a share of the kept runs, within the limit you give.",
  summary:
    "what the runs add up to: the totals (summary), the places worth a look (hotspots), the runs kept as samples (anomalies), one of them (sample); or have certified judges score kept runs (score)",
  usage: "agboss reflect <summary|hotspots|anomalies|sample|score> [options]",
  positionals: "summary | hotspots | anomalies | sample <executionId> | score",
  options: [],
  subcommands: {
    summary: {
      ...READ,
      summary: "the totals of the window and of each workflow with its nodes",
      usage:
        "agboss reflect summary [--since <ISO|duration>] [--workflow <name>] [--build <buildId>] [--experiment <experimentId>] [--tenant <id>] [--profile <list>] [--application <path>] | [--remote <url>]",
      options: WINDOW,
      description:
        "Adds up the rollups of the runs that ended in the window: how many succeeded, failed or were cancelled, feedback, judge verdicts, tokens, spend, p50 and p95 of their duration, error codes, and each workflow's nodes with their visits, errors, retries, tool spins and pauses.",
      examples: [
        { command: "agboss reflect summary --json" },
        { command: "agboss reflect summary --since 30d --workflow support-workflow --json" },
      ],
      seeAlso: ["agboss reflect hotspots", "agboss executions stats"],
    },
    hotspots: {
      ...READ,
      summary: "the places worth a look, the most severe first, each with what to discuss",
      usage:
        "agboss reflect hotspots [--since <ISO|duration>] [--workflow <name>] [--build <buildId>] [--experiment <experimentId>] [--tenant <id>] [--profile <list>] [--application <path>] | [--remote <url>]",
      options: WINDOW,
      description:
        "Fixed rules over the same counters, compared with the window of the same length before: a judge people disagree with, spinning tool calls, cycles that run into maxVisits, the node most of the spend goes to, a latency bottleneck, a cold prompt cache, pauses nobody answers. A workflow with fewer than 20 runs is reported as insufficient-data, which is not health. judgeFirstBlocked says to calibrate that workflow's judge before its verdicts are used.",
      examples: [
        { command: "agboss reflect hotspots --json" },
        { command: "agboss reflect hotspots --workflow support-workflow --since 30d --json" },
      ],
      seeAlso: ["agboss reflect anomalies", "agboss eval shadow-replay"],
    },
    anomalies: {
      ...READ,
      summary: "the runs kept as samples of what went wrong, newest first",
      usage: `agboss reflect anomalies [--bucket <${SAMPLE_KINDS.join("|")}>] [--workflow <name>] [--since <ISO|duration>] [--limit N] [--tenant <id>] [--profile <list>] [--application <path>] | [--remote <url>]`,
      options: [
        text("bucket", `<${SAMPLE_KINDS.join("|")}>`, "one kind of sample", {
          choices: SAMPLE_KINDS,
        }),
        WORKFLOW,
        SINCE,
        text("limit", "N", "the most samples to show (1 to 1000)", { default: "100" }),
        TENANT,
        ...OPERATOR_REMOTE,
      ],
      description:
        "Lists the runs the application kept as samples (@Application({ reflection: Reflection.periodic({ anomalyReservoirPerBucket }) })): the kind, the node, the error code, the spend and the time of each, and the execution id agboss reflect sample and agboss executions get take.",
      examples: [
        { command: "agboss reflect anomalies --bucket tool-spin --json" },
        { command: "agboss reflect anomalies --workflow support-workflow --limit 20 --json" },
      ],
      seeAlso: ["agboss reflect sample <executionId>", "agboss executions get <executionId>"],
    },
    sample: {
      ...READ,
      summary: "one sampled run with the structure of its path",
      usage:
        "agboss reflect sample <executionId> [--show-text] [--tenant <id>] [--profile <list>] [--application <path>] | [--remote <url>]",
      positionals: "<executionId>",
      options: [
        flag(
          "show-text",
          "include the masked input/output preview wrapped as untrusted data (origin: production-trace)",
        ),
        TENANT,
        ...OPERATOR_REMOTE,
      ],
      description:
        'The newest sample kept of the execution: what agboss reflect anomalies shows of it and its structure, the nodes on its path with their visits and errors, its status and its codes. The sample outlives the execution\'s own record. With --show-text, includes the bounded PII-masked input/output preview (sealed under piiSecret when configured) wrapped in { untrusted: true, origin: "production-trace", executionId, preview }.',
      examples: [
        { command: "agboss reflect sample exec-42 --json" },
        { command: "agboss reflect sample exec-42 --show-text --json" },
      ],
      seeAlso: ["agboss reflect anomalies", "agboss executions get <executionId>"],
    },
    score: {
      ...READ,
      cost: "llm",
      network: "online",
      mutates: "writes-store",
      exitCodes: [
        EXIT.ok,
        EXIT.usage,
        EXIT.language,
        EXIT.conflict,
        EXIT.blocked,
        EXIT.outcomeUnknown,
      ],
      summary: "has the application's certified judges score a share of a workflow's kept runs",
      usage:
        "agboss reflect score --workflow <name> --max-spend <usd> [--max-tokens <n>] [--idempotency-key <key>] [--sample <0..1>] [--since <ISO|duration>] [--tenant <id>] [--profile <list>] [--application <path>] | [--remote <url>]",
      options: [
        text("workflow", "<name>", "the workflow whose finished runs are scored (required)"),
        text(
          "max-spend",
          "<usd>",
          "what the judges may cost (required; with --remote the host may have a default, and a ceiling); the call that reaches it is the last one",
        ),
        text("max-tokens", "<n>", "what the judges may use, in tokens, besides --max-spend"),
        text(
          "idempotency-key",
          "<key>",
          "a key of your own for this request: sent again under it within 24 hours, it gives the first one's report and spends nothing more; with --remote and none given the command makes one, and names it when the answer is lost",
        ),
        text(
          "sample",
          "<0..1>",
          "the share of the runs to score (default 0.1, the same runs every time)",
        ),
        text(
          "since",
          "<ISO|duration>",
          "runs that started since then: an ISO 8601 time, or how long ago (12h, 30m, 2w; default 7d); under --idempotency-key give a time, not a duration",
        ),
        TENANT,
        ...OPERATOR_REMOTE,
      ],
      description:
        "Has the judges of @Application({ reflection: Reflection.periodic({ judges }) }) score finished runs of the history and adds the verdicts to the counters summary shows. A judge with a model scores only with the certificate of its calibration, and only while it runs as it was calibrated: any other is reflection.judge-refused (exit 8), nothing spent. A run is scored once per judge, so the command can be run again after any failure, and by several machines at once; under an --idempotency-key a request that still runs, or a key given with another request, is exit 4.",
      examples: [
        { command: "agboss reflect score --workflow support-workflow --max-spend 0.50 --json" },
      ],
      seeAlso: ["agboss reflect summary", "agboss eval score-traces"],
    },
  },
};
