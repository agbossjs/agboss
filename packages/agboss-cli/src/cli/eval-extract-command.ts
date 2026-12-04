import type { CommandSpec } from "./command-spec.js";
import { EVAL_DOCS } from "./eval-docs.js";
import { APPLICATION, PROFILE, text } from "./options.js";

/** `agboss eval extract-cases` (#888). */
export const EVAL_EXTRACT_SUBCOMMAND: Readonly<Record<string, CommandSpec>> = {
  "extract-cases": {
    ...EVAL_DOCS["extract-cases"],
    summary:
      "the cases written in a suite's source as a JSONL dataset (casesFrom), one case a line, beside the suite (cases/<suite>.jsonl); a case that holds a class or a function stays in the source and is listed; the .ts is not edited",
    usage:
      "agboss eval extract-cases [--suite <name>] [--out <file>] [--application <path>] [--profile <list>] [--json]",
    options: [
      text("suite", "<name>", "the @EvalSuite, by its full name; optional with one suite"),
      text(
        "out",
        "<file>",
        "write the dataset here (default cases/<suite>.jsonl beside the suite's file); never overwrites",
      ),
      APPLICATION,
      PROFILE,
    ],
  },
};
