import type { CommandSpec } from "./command-spec.js";
import { EVAL_DIFF_SUBCOMMAND } from "./eval-diff-command.js";
import { EVAL_DOCS } from "./eval-docs.js";
import { EVAL_LEDGER_FILES } from "./eval-trust-commands.js";
import { APPLICATION, flag, text } from "./options.js";

/** `agboss eval migrate-cases` and `eval diff` (#1031). */
export const EVAL_MIGRATE_SUBCOMMAND: Readonly<Record<string, CommandSpec>> = {
  ...EVAL_DIFF_SUBCOMMAND,
  "migrate-cases": {
    ...EVAL_DOCS["migrate-cases"],
    summary:
      "rewrite the casesFrom datasets of a suite, a workflow or every suite with a script of yours; nothing is signed: every case whose surface changed is stale until a person signs the batch, a renamed one is a new draft, a dropped one orphaned",
    usage:
      "agboss eval migrate-cases (--suite <name> | --workflow <name> | --all) --transform <script.ts> [--dry-run] [--application <path>] [--json]",
    options: [
      text("suite", "<name>", "migrate the datasets of this @EvalSuite, by its full name"),
      text(
        "workflow",
        "<name>",
        "migrate the datasets of every suite of this workflow, its node suites too",
      ),
      flag("all", "migrate the datasets of every suite of the application"),
      text(
        "transform",
        "<script.ts>",
        "a module whose default export is (record, { suite, dataset, index }) => record | null: the case as data in, the migrated case out, null to drop it; it is run on each record, never given the ledger",
        { required: true },
      ),
      flag("dry-run", "say what would change and write nothing"),
      ...EVAL_LEDGER_FILES.filter((one) => one.name !== "base"),
      APPLICATION,
    ],
  },
};
