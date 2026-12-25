/** `agboss eval run | show | calibrate | ui` (#396 S4, #397): one command of subcommands, each its own schema. */
import { JUDGE_GATE_OPTIONS, REPLAY_OPTIONS } from "./eval-judge-gate-options.js";
import { AFFECTED, EVAL_PLAN_SUBCOMMANDS } from "./eval-plan-command.js";
import { EVAL_COVERAGE_SUBCOMMAND } from "./eval-coverage-command.js";
import { EVAL_MINE_SUBCOMMANDS } from "./eval-mine-command.js";
import { RUN_PROJECT_OPTIONS } from "./eval-run-project-options.js";
import { EVAL_EXTRACT_SUBCOMMAND } from "./eval-extract-command.js";
import { EVAL_MIGRATE_SUBCOMMAND } from "./eval-migrate-command.js";
import { EVAL_MATRIX_SUBCOMMAND } from "./eval-matrix-command.js";
import { EVAL_SHADOW_SUBCOMMAND } from "./eval-shadow-command.js";
import { EVAL_TRIAGE_SUBCOMMAND } from "./eval-triage-command.js";
import { EVAL_CALIBRATE_SUBCOMMAND } from "./eval-calibrate-command.js";
import { EVAL_CERTIFY_SUBCOMMAND } from "./eval-certify-command.js";
import { EVAL_JUDGE_SUBCOMMANDS } from "./eval-judges-commands.js";
import { EVAL_TRUST_SUBCOMMANDS } from "./eval-trust-commands.js";
import type { CommandSpec } from "./command-spec.js";
import { EVAL_DOCS, EVAL_GROUP_DESCRIPTION } from "./eval-docs.js";
import { APPLICATION, flag, HEADLESS, PROFILE, text } from "./options.js";

const HTML = text("html", "<file>", "write the run as one self-contained HTML report to this file");

export const EVAL_COMMAND: CommandSpec = {
  category: "Testing & Eval",
  description: EVAL_GROUP_DESCRIPTION,
  summary:
    "eval suites run on the application (run), a saved run shown (show), its judges against people's labels (calibrate), the certificates of the judges that score production (certify), a folder of runs served locally (ui), draft cases of a node suite seeded at $0 (seed), kept executions mined at $0 (mine-traces), scored against the suites' checks without re-running a model (score-traces) or replayed through a candidate build in a frozen world (shadow-replay)",
  usage:
    "agboss eval <run|matrix|plan|status|coverage|show|diff|calibrate|certify|rescore-baseline|ui|seed|variants|seed-judge|extract-cases|migrate-cases|mine-traces|score-traces|shadow-replay|triage|find-provenance|surfaces|review|approve|deprecate> [options]",
  positionals:
    "run | matrix | plan | status | coverage | show | diff | calibrate | certify | rescore-baseline | ui | seed | variants | seed-judge | extract-cases | migrate-cases | mine-traces | score-traces | shadow-replay | triage | find-provenance | surfaces | review | approve | deprecate",
  options: [],
  subcommands: {
    run: {
      ...EVAL_DOCS.run,
      summary:
        "run an eval suite: every case up to --runs times (a fast gate stops a case at its first failure; --mode stability runs them all), its checks under the cascade, pass@k / pass^k",
      usage:
        "agboss eval run [--suite <name> | --all | --affected [<base-ref>]] [--concurrency <n>] [--tier <core|full>] [--runs <k>] [--mode <fast-gate|stability>] [--report <run.json>] [--save-baseline [<file.json>]] [--html <file>] [--baseline <file.json> | --no-baseline] [--baseline-dir <dir>] [--project <dir>] [--base <ref>] [--max-spend <usd>] [--max-tokens <n>] [--chaos <rate> --chaos-seed <n> [--chaos-failures <list>]] [--metamorphic | --no-metamorphic] [--skip-judge-gate] [--judge-gate-runs <k>] [--judge-gate-ttl <duration>] [--replay-unchanged] [--no-replay-cache] [--trigger local] [--profile <list>]",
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
        AFFECTED,
        text(
          "tier",
          "<core|full>",
          "full (default) runs every case and writes both sections of the baseline; core runs the core cases and writes the core section only, leaving the full one as it is",
          { choices: ["core", "full"] },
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
          { choices: ["fast-gate", "stability"] },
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
        ...RUN_PROJECT_OPTIONS,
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
        ...[...JUDGE_GATE_OPTIONS, ...REPLAY_OPTIONS],
        APPLICATION,
        PROFILE,
      ],
    },
    ...EVAL_MATRIX_SUBCOMMAND,
    ...EVAL_PLAN_SUBCOMMANDS,
    ...EVAL_COVERAGE_SUBCOMMAND,
    show: {
      ...EVAL_DOCS.show,
      summary: "a saved run artifact: its table, and with --html its HTML report — nothing runs",
      usage: "agboss eval show <run.json> [--html <file>]",
      positionals: "<run.json>",
      options: [HTML],
    },
    ...EVAL_CALIBRATE_SUBCOMMAND,
    ...EVAL_CERTIFY_SUBCOMMAND,
    ui: {
      ...EVAL_DOCS.ui,
      summary:
        "a folder of run artifacts served on 127.0.0.1 behind a token: the runs, each run's report, labels and κ, a run saved as a draft (a draft gates nothing) — nothing runs",
      usage:
        "agboss eval ui [--dir <folder>] [--port N] [--labels-dir <folder>] [--taxonomy <file>] [--labeler <name>] [--headless] [--application <path>]",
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
        HEADLESS,
        APPLICATION,
      ],
    },
    seed: {
      ...EVAL_DOCS.seed,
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
    ...EVAL_JUDGE_SUBCOMMANDS,
    ...EVAL_EXTRACT_SUBCOMMAND,
    ...EVAL_MIGRATE_SUBCOMMAND,
    ...EVAL_TRUST_SUBCOMMANDS,
    ...EVAL_MINE_SUBCOMMANDS,
    ...EVAL_SHADOW_SUBCOMMAND,
    ...EVAL_TRIAGE_SUBCOMMAND,
  },
};
