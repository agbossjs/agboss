import type { CommandSpec } from "./command-spec.js";
import { EVAL_DOCS } from "./eval-docs.js";
import { text } from "./options.js";

/** `agboss eval diff` (#1031). */
export const EVAL_DIFF_SUBCOMMAND: Readonly<Record<string, CommandSpec>> = {
  diff: {
    ...EVAL_DOCS.diff,
    summary:
      "two saved runs or baselines of one suite compared at the workflow's boundary (cases, cohorts, cost, tokens, latency, retries; exit 5 on a regression), and with two builds' snapshots which resting points the candidate can continue — nothing runs",
    usage:
      "agboss eval diff <base.json> <candidate.json> [--base-snapshot <file> --candidate-snapshot <file>] [--json]",
    positionals: "<base.json> <candidate.json>",
    options: [
      text(
        "base-snapshot",
        "<file>",
        "the base build's resume snapshots: agboss describe --json, or agboss snapshots export (with the count resting at each point); needs --candidate-snapshot",
      ),
      text(
        "candidate-snapshot",
        "<file>",
        "the candidate build's snapshot: agboss describe --json; needs --base-snapshot",
      ),
    ],
  },
};
