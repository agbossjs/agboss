import type { CommandSpec } from "./command-spec.js";
import { EVAL_TRUST_DOCS } from "./eval-trust-docs.js";
import { JUDGE_GATE_OPTIONS } from "./eval-judge-gate-options.js";
import { APPLICATION, flag, PROFILE, text } from "./options.js";

/** `agboss eval mine-traces` (#1030) and `agboss eval score-traces` (#865): their schemas. */
export const EVAL_MINE_SUBCOMMANDS: Readonly<Record<string, CommandSpec>> = {
  "find-provenance": {
    ...EVAL_TRUST_DOCS["find-provenance"],
    summary:
      "the files of the project that name an execution, a thread or a tenant an erasure reached (the cases and drafts promoted from production): file, line and id, never a line's text",
    usage:
      "agboss eval find-provenance (--execution <ids> | --thread <ids> | --tenant <id> | --from-file <manifest.jsonl>) [--project <dir>] [--json]",
    options: [
      text("execution", "<ids>", "execution ids, comma-separated (repeatable)", { multiple: true }),
      text("thread", "<ids>", "thread ids, comma-separated (repeatable)", { multiple: true }),
      text("tenant", "<id>", "a tenant: files that name it as a `tenantId` (repeatable)", {
        multiple: true,
      }),
      text(
        "from-file",
        "<manifest.jsonl>",
        "the manifest an `agboss erase` request wrote with its manifest option: one JSON line per execution tree and thread",
      ),
      text("project", "<dir>", "the project to look through (default: the working directory)"),
    ],
  },
  "mine-traces": {
    ...EVAL_TRUST_DOCS["mine-traces"],
    summary:
      "kept executions mined at $0 — live from the history or offline from an executions export — into five buckets (judge-human disagreements, negative feedback, tool-approval declines and edits, incidents, abandoned threads) — and an agent's tool spins (the same call three times in a visit, or one tool failing four times in a row: agent.tool-spin, with the advice to declare loopPolicy); structure only: counts, clusters, component names, codes and a sample's execution id, free text of production only with --show-text, in envelopes that name their origin",
    usage:
      "agboss eval mine-traces (--tenant <id> | --all-tenants | --records <export.jsonl>) [--workflow <name>] [--since <ISO|duration>] [--until <ISO>] [--limit <N>] [--include-running] [--show-text] [--promote-drafts [--suite <name>] [--out <file>]] [--propose-intents] [--export-judge-labels <labels.jsonl>] [--json]",
    options: [
      text("tenant", "<id>", "the tenant whose history is read"),
      flag("all-tenants", "every tenant's history (instead of --tenant)"),
      text(
        "records",
        "<export.jsonl>",
        "read an `agboss executions export` file instead of the live history: no credentials needed",
      ),
      text("workflow", "<name>", "only the executions of this workflow"),
      text(
        "since",
        "<ISO|duration>",
        "only executions started after this ISO 8601 time, or this long ago (7d, 12h; default 30d)",
      ),
      text("until", "<ISO>", "only executions started before this ISO 8601 time"),
      text(
        "limit",
        "<N>",
        "at most this many clusters per bucket, and tool spins, in the output (default 20); --json lists every tool spin",
      ),
      flag(
        "include-running",
        "also the header rows of executions still running (left out by default)",
      ),
      flag(
        "show-text",
        "show the free text of each sample (its input, people's comments and tags) — each piece inside an envelope marked untrusted and as coming from production; never without it",
      ),
      flag(
        "promote-drafts",
        "write a draft per cluster to a drafts file (provenance on each, no production text unless --show-text): never an approved case",
      ),
      text(
        "suite",
        "<name>",
        "with --promote-drafts: the suite the drafts are for (default <workflow>-mined)",
      ),
      text(
        "out",
        "<file>",
        "with --promote-drafts: the drafts file (default <suite>.eval-drafts.json)",
      ),
      flag(
        "propose-intents",
        "write a draft intent change per cohort that agrees in direction (eval-suites/intent-changes/<workflow>/<id>.intent.yaml): a draft until a person gives it its cohorts and an approver signs it — never over a file that is there, never approved",
      ),
      text(
        "export-judge-labels",
        "<labels.jsonl>",
        "write the judge-human disagreements, pseudonymized (no text, no execution id), one JSON line each",
      ),
      APPLICATION,
      PROFILE,
    ],
  },
  "score-traces": {
    ...EVAL_TRUST_DOCS["score-traces"],
    summary:
      "kept executions scored against the checks of the @EvalSuites without re-running a model — live from the history or offline from an executions export: the suite's tools expectations and code judges at $0 on every execution, a model judge on a sample, under a spend limit and through the Judge Gate; structure only, the reason a check failed only with --show-text, in an envelope marked untrusted; each scored execution read for tool spins too (agent.tool-spin, with the advice to declare loopPolicy)",
    usage:
      "agboss eval score-traces [--suite <name> | --workflow <name> | --all] (--tenant <id> | --all-tenants | --records <export.jsonl>) [--since <ISO|duration>] [--until <ISO>] [--sample <0..1>] [--concurrency <N>] [--max-spend <usd>] [--max-tokens <n>] [--include-running] [--mark-anomalies] [--show-text] [--out <score-traces.jsonl>] [--limit <N>] [--judge-gate-runs <k>] [--judge-gate-ttl <duration>] [--trigger local] [--json]",
    options: [
      text(
        "suite",
        "<name>",
        "score against this @EvalSuite of a workflow (optional with one suite)",
      ),
      text(
        "workflow",
        "<name>",
        "score the executions of this workflow, against the suites that run it",
      ),
      flag(
        "all",
        "score against every suite of a workflow; each execution against the suites of its workflow",
      ),
      text("tenant", "<id>", "the tenant whose history is read"),
      flag("all-tenants", "every tenant's history (instead of --tenant)"),
      text(
        "records",
        "<export.jsonl>",
        "read an `agboss executions export` file instead of the live history: no credentials needed to read it",
      ),
      text(
        "since",
        "<ISO|duration>",
        "only executions started after this ISO 8601 time, or this long ago (7d, 12h; default 30d)",
      ),
      text("until", "<ISO>", "only executions started before this ISO 8601 time"),
      text(
        "sample",
        "<0..1>",
        "the fraction of executions a model judge reads (default 0.1, the same executions on every run); the deterministic checks read all of them",
      ),
      text("concurrency", "<N>", "how many executions are scored at once (default 1)"),
      text(
        "max-spend",
        "<usd>",
        "what the model judges may cost: none runs without this or --max-tokens; once reached, the judges stop and the rest is scored at $0",
      ),
      text(
        "max-tokens",
        "<n>",
        "what the model judges may use, in tokens: the twin of --max-spend",
      ),
      flag(
        "include-running",
        "also the header rows of executions still running (left out by default)",
      ),
      flag(
        "mark-anomalies",
        "on the live history: mark an execution that failed a check (anomaly score-traces.failed) and one whose agent spun on a tool (anomaly agent.tool-spin), so a payload compaction never strips it",
      ),
      flag(
        "show-text",
        "show why a check failed — inside an envelope marked untrusted and as coming from production; never without it",
      ),
      text("out", "<file>", "write every score as a JSON line to this file"),
      text(
        "limit",
        "<N>",
        "at most this many failed executions, and tool spins, in the output (default 20)",
      ),
      ...JUDGE_GATE_OPTIONS.filter((option) => option.name !== "skip-judge-gate"),
      APPLICATION,
      PROFILE,
    ],
  },
};
