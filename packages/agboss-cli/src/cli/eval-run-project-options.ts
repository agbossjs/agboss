import { text, type OptionSpec } from "./options.js";

/** What `eval run` needs to read the project's approvals (#1449): where they are and which branch is the base. */
export const RUN_PROJECT_OPTIONS: readonly OptionSpec[] = [
  text(
    "project",
    "<dir>",
    "the project's root, where gates.yaml, signers.jsonl, eval/ and eval-suites/intent-changes/ are (default: the folder with the package.json above the application): the approvals a failed case is attributed from (#1449) and --save-baseline is checked against",
  ),
  text(
    "base",
    "<ref>",
    "the base branch's git ref: an approval the base's ledger already holds is older than this change set, so a failed case is not said to be judged against a rewritten expectation",
  ),
];
