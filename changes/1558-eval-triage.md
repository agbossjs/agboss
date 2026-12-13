---
section: Added
issue: 1558
---

**`agboss eval triage` sorts the failed approved cases of a run into regression and intent change before anything is signed** (#1558):
at `$0` and offline it routes judge-unreliable, simulator-invalid, suspected-provider-drift and inconclusive failures to their
remediation, locks every invariant case into `regression`, calls a signature with no semantic change `structural`, and clusters the
rest by (workflow, node, cohorts, failed checks, agreeing drafts) into three closed questions per cluster. Answers (bound to the
plan's hash; `eval.triage-stale-plan`, `eval.triage-invariant-forbidden`) sort every case — "not sure" is always `undecided` — and
with `--write-intents` draft one unsigned `.intent.yaml` per (workflow, cohorts, statement), recording the person's statement and
answers as `eval-triage` evidence (`IntentEvidence` is now `mine-traces` | `eval-triage`; existing files read and hash as before).
It never signs and never writes `eval/approvals.jsonl`. `agboss-evolve` Playbook 6 drives it through the agent's question tool.
`TriagePlan`, `TriageAnswers`, `TriageResult` and `TriageIntentEvidence` join `@agboss/core/internal`. No migration.
