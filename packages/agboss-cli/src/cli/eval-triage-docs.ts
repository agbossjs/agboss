/** What `agboss help eval triage` says beyond the options (#1558, #1494). */
import type { Category, CommandDoc } from "./command-spec.js";
import { EXIT } from "./command-spec.js";

export const EVAL_TRIAGE_DOCS: {
  readonly triage: CommandDoc & { readonly category: Category };
} = {
  triage: {
    layer: "project-gate",
    interactive: "headless",
    category: "Production Flywheel",
    description:
      "Sorts the failed approved cases of a saved run (--report) into regression (a code or prompt fix), intent-change-candidate (the business rule intentionally moved for a cohort), structural (nothing that says what is right moved) and undecided, at $0 and offline: no model is called. Step 1, without --answers, prints a plan: judge-unreliable, simulator-invalid and suspected-provider-drift / inconclusive failures are routed to their remediation with no question, every invariant case (an invariant, security, path-scope, compensation, budget, tenancy or pii cohort, a ledger invariant, a case whose tool invariant failed) is locked into regression, a signature with no semantic change goes to structural, and the rest are clustered by (workflow, node, cohorts, failed checks, agreeing drafts) so 50 red cases with two causes are two sets of three closed questions — answered by a person through the coding agent's own question tool. Step 2, with --answers, binds the answers to the exact plan (planHash; another plan is eval.triage-stale-plan), sorts every case ('not sure' is always undecided), and with --write-intents drafts one unsigned eval-suites/intent-changes/<workflow>/<id>.intent.yaml per (workflow, cohorts, statement) — the person's own statement, the scope, and the answers as eval-triage evidence — completing an agreeing mine-traces draft when there is one, then prints the agboss eval approve commands a person types. An answer that reaches an invariant is eval.triage-invariant-forbidden. It never signs and never writes eval/approvals.jsonl. The free text of a run is shown only with --show-text, marked untrusted. --per-case, or an answer of decision split, asks one case at a time.",
    examples: [
      { command: "agboss eval triage --report .agboss/eval/red.run.json --json" },
      {
        command:
          "agboss eval triage --report .agboss/eval/red.run.json --answers .agboss/eval/triage-answers.json --write-intents --json",
        description: "sort every case by the person's answers and draft the unsigned intent change",
      },
      { command: "agboss eval triage --report .agboss/eval/red.run.json --per-case --json" },
    ],
    cost: "free",
    network: "offline",
    mutates: "writes-repo",
    exitCodes: [EXIT.ok, EXIT.usage, EXIT.language],
    seeAlso: ["agboss eval approve", "agboss eval review", "agboss eval mine-traces"],
  },
};
