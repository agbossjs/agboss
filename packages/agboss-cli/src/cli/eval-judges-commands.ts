import type { CommandSpec } from "./command-spec.js";
import { EVAL_RESCORE_SUBCOMMAND } from "./eval-rescore-command.js";
import { EVAL_SEED_JUDGE_SUBCOMMAND } from "./eval-seed-judge-command.js";

/** The verbs around a model judge's fixtures and baselines (#871): `seed-judge` and `rescore-baseline`. */
export const EVAL_JUDGE_SUBCOMMANDS: Readonly<Record<string, CommandSpec>> = {
  ...EVAL_SEED_JUDGE_SUBCOMMAND,
  ...EVAL_RESCORE_SUBCOMMAND,
};
