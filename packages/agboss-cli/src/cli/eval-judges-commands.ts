import type { CommandSpec } from "./command-spec.js";
import { EVAL_RESCORE_SUBCOMMAND } from "./eval-rescore-command.js";
import { EVAL_SEED_JUDGE_SUBCOMMAND } from "./eval-seed-judge-command.js";
import { EVAL_VARIANTS_SUBCOMMAND } from "./eval-variants-command.js";

/** The verbs around model-backed seeding, judge fixtures and baselines (#870, #871). */
export const EVAL_JUDGE_SUBCOMMANDS: Readonly<Record<string, CommandSpec>> = {
  ...EVAL_VARIANTS_SUBCOMMAND,
  ...EVAL_SEED_JUDGE_SUBCOMMAND,
  ...EVAL_RESCORE_SUBCOMMAND,
};
