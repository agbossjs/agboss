/** `agboss reflect summary | hotspots | anomalies | sample` (#1664): what the application's runs add up to, one command of subcommands. */
import type { CommandSpec } from "./command-spec.js";
import { EXIT } from "./command-spec.js";
import { OPERATOR_REMOTE, TENANT } from "./operator-options.js";
import { text, type OptionSpec } from "./options.js";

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
  SINCE,
  WORKFLOW,
  text("build", "<buildId>", "the runs of one build"),
  text(
    "experiment",
    "<experimentId>",
    "the runs of one online experiment; without it only the primary runs count, no canary and no shadow run",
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
    "What the application's runs add up to, from the counters it records at no model cost and keeps after the runs' own records are gone (@Application({ reflection })): summary gives the totals, hotspots the places worth a look with what to discuss about each, anomalies the runs kept as samples, and sample one of them. Names, codes and numbers only: no input, no answer, no free text. Nothing is written and no model is called.",
  summary:
    "what the runs add up to: the totals (summary), the places worth a look (hotspots), the runs kept as samples (anomalies), one of them (sample)",
  usage: "agboss reflect <summary|hotspots|anomalies|sample> [options]",
  positionals: "summary | hotspots | anomalies | sample <executionId>",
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
        "agboss reflect sample <executionId> [--tenant <id>] [--profile <list>] [--application <path>] | [--remote <url>]",
      positionals: "<executionId>",
      options: [TENANT, ...OPERATOR_REMOTE],
      description:
        "The newest sample kept of the execution: what agboss reflect anomalies shows of it and its structure, the nodes on its path with their visits and errors, its status and its codes. The sample outlives the execution's own record.",
      examples: [{ command: "agboss reflect sample exec-42 --json" }],
      seeAlso: ["agboss reflect anomalies", "agboss executions get <executionId>"],
    },
  },
};
