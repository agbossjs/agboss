import type { CommandSpec } from "./command-spec.js";
import { EVAL_EVOLVE_DOCS } from "./eval-evolve-docs.js";
import { APPLICATION, flag, PROFILE, text } from "./options.js";

/** `agboss eval calibrate` (#396 PR 4, #871 AC3, decisions 69, 96 & 107). */
export const EVAL_CALIBRATE_SUBCOMMAND: Readonly<Record<string, CommandSpec>> = {
  calibrate: {
    ...EVAL_EVOLVE_DOCS.calibrate,
    summary:
      "calibrate judges against people's labels from a saved run (--report), production traces (--traces + mine-traces disagreement exports), or live judge-only runs (--judge <J> --live at $0 agent cost): TPR, TNR, Cohen's κ, confusion and disagreements",
    usage:
      "agboss eval calibrate (--report <run.json> | --traces <jsonl> | --fixtures <path>) [--labels <file-or-dir>] [--judge <name>] [--live] [--max-spend <usd>] [--max-tokens <n>] [--application <path>] [--profile <list>] [--json]",
    options: [
      text("report", "<run.json>", "the saved eval run artifact whose judges are calibrated"),
      text(
        "traces",
        "<jsonl>",
        "production trace-scores JSONL (offline) or exported execution records (with --live)",
      ),
      text(
        "fixtures",
        "<path>",
        "a JudgeFixture JSONL file to score live (requires --live --judge <name>)",
      ),
      text(
        "labels",
        "<file-or-dir>",
        "labels JSONL file or directory of .jsonl files (accepts EvalLabel and mine-traces disagreement exports; default eval/labels/<suite>.jsonl)",
      ),
      text(
        "judge",
        "<name>",
        "the targeted @Judge name (required with --live; optional filter offline)",
      ),
      flag(
        "live",
        "run only the targeted @Judge against recorded masked inputs at $0 agent cost (requires --judge)",
      ),
      text("max-spend", "<usd>", "stop --live judge calls once this much is spent"),
      text("max-tokens", "<n>", "stop --live judge calls once this many tokens are spent"),
      APPLICATION,
      PROFILE,
    ],
  },
};
