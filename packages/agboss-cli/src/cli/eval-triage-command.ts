import type { CommandSpec } from "./command-spec.js";
import { EVAL_TRIAGE_DOCS } from "./eval-triage-docs.js";
import { APPLICATION, flag, text } from "./options.js";

/** `agboss eval triage` (#1558). */
export const EVAL_TRIAGE_SUBCOMMAND: Readonly<Record<string, CommandSpec>> = {
  triage: {
    ...EVAL_TRIAGE_DOCS.triage,
    summary:
      "the failed approved cases of a saved run sorted at $0 into regression, intent-change-candidate, structural and undecided: harness problems and invariants without a question, the rest as a few closed questions per cluster; answers draft unsigned intent changes and print the approve commands — never signs",
    usage:
      "agboss eval triage --report <run.json> [--answers <answers.json>] [--write-intents [--cohort-wide]] [--per-case] [--show-text] [--application <path>] [--project <dir>] [--json]",
    options: [
      text(
        "report",
        "<run.json>",
        "the saved run (agboss eval run --report) whose red cases are sorted",
        {
          required: true,
        },
      ),
      text(
        "answers",
        "<answers.json>",
        'the person\'s answers to the plan: { planHash, splitClusters?, clusters: [{ clusterId, ruleChanged, cohorts?, newBehaviourWanted?, statement? } | { clusterId, decision: "split" }] }',
      ),
      flag(
        "write-intents",
        "with --answers: write the unsigned eval-suites/intent-changes/<workflow>/<id>.intent.yaml drafts (never eval/approvals.jsonl)",
      ),
      flag(
        "cohort-wide",
        "with --write-intents: omit scope.cases so the drafted intent covers every case matching scope.cohorts and scope.nodes (default: lock scope.cases to the answered clusters' caseIds)",
      ),
      flag("per-case", "ask one case at a time instead of one set of questions per cluster"),
      flag(
        "show-text",
        "include masked text excerpts of the failed checks, each marked untrusted (#1030); structure only without it",
      ),
      text(
        "project",
        "<dir>",
        "the project's root, where gates.yaml, signers.jsonl, eval/ and eval-suites/intent-changes/ are (default: the folder with the package.json above the application)",
      ),
      APPLICATION,
    ],
  },
};
