import type { CliCode } from "./cli-codes.js";

/** The failures of `agboss eval triage` (#1558): its answers are untrusted input, bound to the plan they answer. */
export const TRIAGE_CODES: readonly CliCode[] = [
  {
    code: "eval.triage-invariant-forbidden",
    kind: "usage",
    means:
      "agboss eval triage: an answer reaches an invariant — it names an invariant cohort, or a case the plan locked into regression — and no evaluation outcome relaxes an invariant",
    fix: "an invariant case is a regression: fix the code; answer only the clusters the plan asks about, with cohorts it offers",
  },
  {
    code: "eval.triage-stale-plan",
    kind: "usage",
    means:
      "agboss eval triage: the answers were given for another plan — the run, the cases, the drafts or --per-case changed since the plan's questions were asked",
    fix: "run agboss eval triage again, with the same flags the answers need, and answer the new plan (copy its planHash)",
  },
  {
    code: "eval.triage-path-refused",
    kind: "usage",
    means:
      "agboss eval triage: a draft would be written outside eval-suites/intent-changes/<workflow>/ — the run names a workflow that is not a folder name, or a folder of the path is a symbolic link out of the project",
    fix: "run the suites again to write a run file, and keep eval-suites/intent-changes/ inside the project",
  },
];
