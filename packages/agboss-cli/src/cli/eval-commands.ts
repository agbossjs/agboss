/** `agboss eval run | score | show | calibrate | ui` (#396 S4, #397): one command of subcommands, each its own schema. */
import { EVAL_TRUST_SUBCOMMANDS } from "./eval-trust-commands.js";
import {
  APPLICATION,
  flag,
  PROFILE,
  START,
  text,
  type CommandSpec,
  type OptionSpec,
} from "./options.js";

/** `--html <file>`: the run as one self-contained HTML page (#397). */
const HTML = text("html", "<file>", "write the run as one self-contained HTML report to this file");

export const EVAL_COMMAND: CommandSpec = {
  summary:
    "eval suites run on the application (run), a saved run shown (show), its judges against people's labels (calibrate), a folder of runs served locally (ui), recorded runs scored with Jev (score), draft cases of a node suite seeded at $0 (seed)",
  usage:
    "agboss eval <run|score|show|calibrate|ui|seed|surfaces|review|approve|deprecate> [options]",
  positionals:
    "run | score | show | calibrate | ui | seed | surfaces | review | approve | deprecate",
  options: [],
  subcommands: {
    run: {
      summary:
        "run an eval suite: every case up to --runs times (a fast gate stops a case at its first failure; --mode stability runs them all), its checks under the cascade, pass@k / pass^k",
      usage:
        "agboss eval run [--suite <name> | --all] [--concurrency <n>] [--tier <core|full>] [--runs <k>] [--mode <fast-gate|stability>] [--report <run.json>] [--save-baseline [<file.json>]] [--html <file>] [--baseline <file.json> | --no-baseline] [--baseline-dir <dir>] [--max-spend <usd>] [--max-tokens <n>] [--chaos <rate> --chaos-seed <n> [--chaos-failures <list>]] [--metamorphic | --no-metamorphic] [--skip-judge-gate] [--judge-gate-runs <k>] [--judge-gate-ttl <duration>] [--profile <list>]",
      options: [
        text(
          "suite",
          "<name>",
          "the @EvalSuite, by its full name (refunds-eval-suite); optional with one suite",
        ),
        flag(
          "all",
          "every suite of the application, its app built once; each against its own baseline in --baseline-dir; --report and --html then name folders (one file per suite); --save-baseline saves every suite or none",
        ),
        text(
          "tier",
          "<core|full>",
          "full (default) runs every case and writes both sections of the baseline; core runs the core cases and writes the core section only, leaving the full one as it is",
        ),
        text(
          "concurrency",
          "<n>",
          "how many cases run at once, each on a worker of its own (default 1); not with --chaos",
        ),
        text(
          "runs",
          "<k>",
          "how many times each case is planned to run: the k of pass@k / pass^k (default: the suite's runs, else 1; 3 with --mode stability)",
        ),
        text(
          "mode",
          "<fast-gate|stability>",
          "fast-gate (default) stops a case at its first failed run and variant — the runs left are skipped, pass@k unknown; stability runs every planned run and variant",
        ),
        text("report", "<run.json>", "write the run artifact (agboss.eval-run) to this file"),
        text(
          "save-baseline",
          "[<file.json>]",
          "write what the run measured as the suite's baseline — the file given, else <baseline-dir>/<suite>[.<profile>].baseline.json; refused for a run that was cut short by a limit or has a failing case",
          { optionalValue: true },
        ),
        HTML,
        text(
          "baseline",
          "<file.json>",
          "compare each case with this baseline or run artifact instead of the suite's own; exit 5 when a case regressed",
        ),
        flag(
          "no-baseline",
          "do not compare with the suite's baseline (by default a suite that has one is gated against it)",
        ),
        text(
          "baseline-dir",
          "<dir>",
          "where the suites' baselines are (default eval-suites/baselines)",
        ),
        text(
          "max-spend",
          "<usd>",
          "stop starting runs once the run has spent this much, in USD; the runs left are skipped (exit 8, eval.budget-exceeded; nothing is saved as a baseline)",
        ),
        text(
          "max-tokens",
          "<n>",
          "the same limit in tokens — an unpriced provider never reaches a spend limit (exit 8, eval.budget-exceeded)",
        ),
        text(
          "chaos",
          "<rate>",
          "inject failures into this share of the model calls (0.2); needs --chaos-seed",
        ),
        text(
          "chaos-seed",
          "<n>",
          "the seed of the injected failures: the same seed, the same failures",
        ),
        text(
          "chaos-failures",
          "<list>",
          "what is injected: rate-limited, timeout, truncated-response (default: all)",
        ),
        flag(
          "metamorphic",
          "run each case's variants too, each against the relation it declares (check metamorphic); on by default with --mode stability",
        ),
        flag("no-metamorphic", "with --mode stability: do not run the variants"),
        flag(
          "skip-judge-gate",
          "do not verify the suite's model judges on their fixtures first: the run is unverified; refused with --save-baseline",
        ),
        text(
          "judge-gate-runs",
          "<k>",
          "how many times each fixture is run through a judge in the Judge Gate (default 1)",
        ),
        text(
          "judge-gate-ttl",
          "<duration>",
          "reuse a reliable Judge Gate verdict of the same judge surface for this long (30m, 24h, 7d; 0: never); default judgeGateTtl of gates.yaml",
        ),
        APPLICATION,
        PROFILE,
      ],
    },
    score: {
      summary: "score recent runs of a start's workflow with Jev",
      usage: "agboss eval score [--start <name>] [--version <v>] [--limit N] [--profile <list>]",
      options: [
        START,
        APPLICATION,
        text("version", "<v>", "only runs of this prompt version"),
        text("limit", "N", "how many runs", { default: "100" }),
        PROFILE,
      ],
    },
    show: {
      summary: "a saved run artifact: its table, and with --html its HTML report — nothing runs",
      usage: "agboss eval show <run.json> [--html <file>]",
      positionals: "<run.json>",
      options: [HTML],
    },
    calibrate: {
      summary:
        "a saved run's judges against people's labels: Cohen's κ, confusion, disagreements by metric",
      usage: "agboss eval calibrate --report <run.json> [--labels <labels.jsonl>]",
      options: [
        text("report", "<run.json>", "the run artifact whose judges are calibrated", {
          required: true,
        }),
        text(
          "labels",
          "<labels.jsonl>",
          "the labels, one JSON line each (default eval/labels/<suite>.jsonl)",
        ),
      ],
    },
    ui: {
      summary:
        "a folder of run artifacts served on 127.0.0.1 behind a token: the runs, each run's report, labels and κ, a run saved as a golden case — nothing runs",
      usage:
        "agboss eval ui [--dir <folder>] [--port N] [--labels-dir <folder>] [--taxonomy <file>] [--labeler <name>] [--application <path>]",
      options: [
        text("dir", "<folder>", "the folder of run artifacts (*.json)", {
          default: ".agboss/eval",
        }),
        text("port", "N", "the port on 127.0.0.1; 0 for a free one", { default: "4317" }),
        text("labels-dir", "<folder>", "where labels are written, <suite>.jsonl each", {
          default: "eval/labels",
        }),
        text("taxonomy", "<file>", "the failure tags a label may carry", {
          default: "eval/failure-taxonomy.yaml",
        }),
        text("labeler", "<name>", "who labels, as the forms start (default: the system user)"),
        APPLICATION,
      ],
    },
    seed: {
      summary:
        "draft cases of a suite of one node at $0, written beside the suite (<suite>.eval-drafts.json): what a VCR cassette observed (no expectation, no input — a cassette keeps request hashes) and inputs a DTO accepts at its bounds; a route no run reaches is listed as unresolved",
      usage:
        "agboss eval seed [--suite <name>] [--from-cassette <path>] [--count <n>] [--out <file>] [--json]",
      options: [
        text(
          "suite",
          "<name>",
          "the @EvalSuite of one node, by its full name; optional with one suite",
        ),
        text(
          "from-cassette",
          "<path>",
          "a VCR cassette (*.cassette.json): its recorded runs of the node become drafts of what was observed",
        ),
        text("count", "<n>", "at most this many structural inputs (default 5)"),
        text(
          "out",
          "<file>",
          "write the drafts here (default <suite>.eval-drafts.json beside the suite)",
        ),
        APPLICATION,
      ],
    },
    ...EVAL_TRUST_SUBCOMMANDS,
  },
};

/** `agboss generate eval-case`'s own options (#396 PR 8): the suite and the kept execution. */
export const EVAL_CASE_OPTIONS: readonly OptionSpec[] = [
  text("suite", "<name>", "eval-case: the eval suite to add the case to (optional with one)"),
  text("from-execution", "<executionId>", "eval-case: the kept execution the case is drafted from"),
  text("tenant", "<id>", "eval-case: the execution's tenant, when two tenants have the id"),
  PROFILE,
];
