import type { CommandSpec } from "./command-spec.js";
import { JUDGE_GATE_OPTIONS, REPLAY_OPTIONS } from "./eval-judge-gate-options.js";
import { EVAL_DOCS } from "./eval-docs.js";
import { AFFECTED } from "./eval-plan-command.js";
import { APPLICATION, flag, text } from "./options.js";

/** `agboss eval matrix` (#1476). */
export const EVAL_MATRIX_SUBCOMMAND: Readonly<Record<string, CommandSpec>> = {
  matrix: {
    ...EVAL_DOCS.matrix,
    summary:
      "the same suites under a base profile and candidate profiles in one run, on one shared spend cap: pass@k, pass^k, cost, tokens and latency side by side, each candidate against the base by suite and cohort (exit 8 when the cap stops it)",
    usage:
      "agboss eval matrix --profiles <base,cand1[,cand2…]> [--suite <name> | --workflow <name> | --all | --affected [<base-ref>]] [--tier <core|full>] [--runs <k>] [--mode <fast-gate|stability>] [--concurrency <n>] [--max-spend <usd>] [--max-tokens <n>] [--report <file.json>] [--skip-judge-gate] [--judge-gate-runs <k>] [--replay-unchanged] [--no-replay-cache] [--trigger local] [--application <path>] [--json]",
    options: [
      text(
        "profiles",
        "<base,cand1[,cand2…]>",
        "at least two distinct profiles of src/config/<name>.config.ts|yaml (each as --profile takes it: one name, or a+b layered), the first the base every other is compared with; an unknown name is exit 2 before any model is called",
        { required: true },
      ),
      text(
        "suite",
        "<name>",
        "the @EvalSuite of a workflow, by its full name; optional with one suite",
      ),
      text("workflow", "<name>", "every suite of this workflow"),
      flag("all", "every suite of a workflow of the application"),
      AFFECTED,
      text("tier", "<core|full>", "full (default) runs every case; core runs the core cases only", {
        choices: ["core", "full"],
      }),
      text(
        "runs",
        "<k>",
        "how many times each case is planned to run: the k of pass@k / pass^k (default: the suite's runs, else 1; 3 with --mode stability)",
      ),
      text(
        "mode",
        "<fast-gate|stability>",
        "fast-gate (default) stops a case at its first failed run; stability runs every planned run and variant",
        { choices: ["fast-gate", "stability"] },
      ),
      text(
        "concurrency",
        "<n>",
        "how many cases run at once, each on a worker of its own (default 1)",
      ),
      text(
        "max-spend",
        "<usd>",
        "one cap for the whole matrix — every profile, suite, judge and variant: once reached no run starts, a profile it cut short or never started is not compared, exit 8 (eval.budget-exceeded)",
      ),
      text(
        "max-tokens",
        "<n>",
        "the same cap in tokens — an unpriced provider (a local model) never reaches a spend cap",
      ),
      text(
        "report",
        "<file.json>",
        "write the matrix (agboss.eval-matrix) and every run's artifact to this file",
        { writes: true },
      ),
      ...[...JUDGE_GATE_OPTIONS.filter((one) => one.name !== "judge-gate-ttl"), ...REPLAY_OPTIONS],
      APPLICATION,
    ],
  },
};
