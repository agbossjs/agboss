/** `agboss eval coverage` (#867): the spec of the subcommand. */
import type { CommandSpec } from "./command-spec.js";
import { EVAL_DOCS } from "./eval-docs.js";
import { EVAL_LEDGER_FILES } from "./eval-trust-commands.js";
import { APPLICATION, flag, text } from "./options.js";

export const EVAL_COVERAGE_SUBCOMMAND: Readonly<Record<string, CommandSpec>> = {
  coverage: {
    ...EVAL_DOCS.coverage,
    summary:
      "which nodes of the workflow graph an approved case ran live and checked, by the union of the workflow suites and the suites of one node: declared, live, asserted and replayed apart, spend, tokens, latency, retries and cohorts per node — nothing runs, no key (--json: agboss.eval-coverage)",
    usage:
      "agboss eval coverage [--suite <name> | --workflow <name> | --all] [--baseline-dir <dir> | --reports <glob>] [--no-blind-nodes] [--html <file>] [--json] [--application <path>]",
    options: [
      text(
        "suite",
        "<name>",
        "only this suite's evidence: a node another suite covers shows blind here",
      ),
      text(
        "workflow",
        "<name>",
        "the nodes of this workflow, by the union of every suite that covers them (workflow suites and suites of one node)",
      ),
      flag("all", "every node of the application, by the union of every suite (the default)"),
      text(
        "baseline-dir",
        "<dir>",
        "where the suites' baselines are (default eval-suites/baselines): what coverage reads when --reports is not given",
      ),
      text(
        "reports",
        "<glob>",
        "read these run artifacts (eval run --report) instead of the baselines: a glob inside the working directory (`*` and `?` in a name, `**` for any depth; no link is followed out of it); the baselines are what they are compared with. Two artifacts of one suite are refused",
      ),
      flag(
        "no-blind-nodes",
        "exit 7 (eval.blind-nodes) while a node of the selection is not verified: drafts, stale items, retired cases and replayed visits never lift a node",
      ),
      text("html", "<file>", "write the report as one self-contained HTML page to this file"),
      ...EVAL_LEDGER_FILES,
      APPLICATION,
    ],
  },
};
