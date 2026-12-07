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
      "rewrite the casesFrom datasets (or, with --holdout-only, the custodian's hidden holdout set into --out) of a suite, a workflow or every suite with a script of yours; nothing is signed",
    usage:
      "agboss eval migrate-cases (--suite <name> | --workflow <name> | --all) [--holdout-only [--out <file>] [--holdout-store <dir>]] [--transform <script.ts>] [--rename <old=new>…] [--rename-map <file.json>] [--dry-run] [--application <path>] [--json]",
    options: [
      text("suite", "<name>", "migrate the datasets of this @EvalSuite, by its full name"),
      text(
        "workflow",
        "<name>",
        "migrate the datasets of every suite of this workflow, its node suites too",
      ),
      flag("all", "migrate the datasets of every suite of the application"),
      flag(
        "holdout-only",
        "migrate the verified hidden set pinned by holdoutReference in the holdout store instead of visible casesFrom datasets, writing the unsigned migrated set to --out for agboss holdout rotate",
      ),
      text(
        "out",
        "<file>",
        "where --holdout-only writes the unsigned migrated hidden set (JSONL or YAML, mode 0600, or a directory when migrating several suites)",
      ),
      text(
        "holdout-store",
        "<dir>",
        "the holdout store for --holdout-only, a directory outside the working tree (default AGBOSS_HOLDOUT_STORE)",
      ),
      text(
        "transform",
        "<script.ts>",
        "a module whose default export is (record, { suite, dataset, index }) => record | null: the case as data in, the migrated case out, null to drop it; it is run on each record, never given the ledger; optional when --rename or --rename-map is given",
      ),
      text(
        "rename",
        "<old=new>",
        "a name renamed in the source — a graph node, a suite or a judge: the nodes' names in the suites' baselines and model cassettes move with it; repeat it for more (never split at a comma); a name moves once",
        { multiple: true },
      ),
      text(
        "rename-map",
        "<file.json>",
        'the same as an object of old names to new ones ({ "old-name": "new-name" })',
      ),
      text(
        "baseline-dir",
        "<dir>",
        "where the suites' baselines are (default eval-suites/baselines)",
      ),
      flag("dry-run", "say what would change and write nothing"),
      ...EVAL_LEDGER_FILES.filter((one) => one.name !== "base"),
      APPLICATION,
    ],
  },
};
