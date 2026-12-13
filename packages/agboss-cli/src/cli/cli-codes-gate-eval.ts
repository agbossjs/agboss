import type { CliCode } from "./cli-codes.js";

/** The codes of the `eval` stage of `gate run` (#1464, #864, decision 127) that no other command ends with. */
export const GATE_EVAL_CODES: readonly CliCode[] = [
  {
    code: "eval.holdout-unavailable",
    kind: "eval-blocked",
    means:
      "a gate asks for the hidden holdout set (holdout: true, holdoutMaxAge) and it cannot be reached here: not a release or a schedule on a protected ref, no holdout store or key, the month's query budget spent, or a reference that does not verify",
    fix: "run the gate on a release or a schedule of a protected ref with the holdout store configured (#1468)",
  },
  {
    code: "eval.cache-tracked-in-git",
    kind: "gate",
    means:
      "git tracks a file of .agboss/eval-cache/: the cache is derived from one machine's runs and is never committed",
    fix: "git rm --cached -r .agboss/eval-cache, and add .agboss/ to .gitignore",
  },
  {
    code: "gate.cache-attest-link",
    kind: "gate",
    means:
      "cache-attestation.json is a link: the eval cache is not attested, and the gate never writes through a link",
    fix: "remove the link; the protected gate writes the attestation again",
  },
  {
    code: "eval.judge-changed",
    kind: "eval-blocked",
    means:
      "a judge of the suite changed since its baseline was measured (or the baseline waits for a rescore): a baseline measured under another judge cannot be compared with a run scored by this one, so the run stopped at $0 before the Judge Gate and any agent call",
    fix: "agboss eval rescore-baseline --from-run <run.json> --save-baseline scores the saved run again with the new judge; or measure everything again with agboss eval run --suite <name> --save-baseline",
  },
  {
    code: "eval.rescore-no-baseline",
    kind: "eval-blocked",
    means:
      "the suite has no baseline (of the run's tier) that can be read, so there is nothing to rescore",
    fix: "save one with agboss eval run --suite <name> --save-baseline",
  },
  {
    code: "eval.rescore-stale",
    kind: "eval-blocked",
    means:
      "the baseline cannot be rescored from this run: the run artifact is of another configuration or case than the baseline, or more than the judges changed",
    fix: "run the suite again: agboss eval run --suite <name> --save-baseline",
  },
  {
    code: "eval.rescore-nothing",
    kind: "usage",
    means: "no judge of the suite changed since its baseline was measured",
    fix: "nothing to do; agboss eval status says where the evaluation stands",
  },
  {
    code: "eval.rescore-no-judged",
    kind: "eval-blocked",
    means:
      "a run of the artifact kept no record of what its judges were shown (it was written before a run kept it)",
    fix: "run the suite again and keep the report with --report",
  },
  {
    code: "eval.rescore-incomplete",
    kind: "eval-blocked",
    means:
      "a changed judge's verdict is not in the replay cache, and the judges' models were not allowed",
    fix: "--fill-missing asks the judges' models for the missing verdicts, within --max-spend and --max-tokens",
  },
  {
    code: "eval.rescore-cache-unattested",
    kind: "usage",
    means: "a pull request rescores only from the project's own attested cache",
    fix: "omit --from-cache, or name the project's .agboss/eval-cache",
  },
  {
    code: "eval.rescore-cache-missing",
    kind: "usage",
    means: "--from-cache names a folder that is not there",
    fix: "name the replay cache folder",
  },
  {
    code: "eval.rescore-cache-link",
    kind: "usage",
    means: "--from-cache names a symbolic link or a file: a link would point the cache anywhere",
    fix: "name the real folder",
  },
  {
    code: "eval.variants-no-models",
    kind: "language",
    means: "the application has no configured model provider to synthesize variant drafts with",
    fix: "declare a @ModelProvider on the application or pass --provider <name>",
  },
  {
    code: "eval.traces-not-found",
    kind: "usage",
    means: "the traces JSONL file named by --traces was not found",
    fix: "pass the path written by agboss eval score-traces --out or agboss executions export --out",
  },
  {
    code: "eval.traces-invalid",
    kind: "usage",
    means: "the --traces file is not valid JSONL of trace scores or exported execution records",
    fix: "fix or regenerate the file named in the error",
  },
  {
    code: "eval.fixtures-not-found",
    kind: "usage",
    means: "the fixtures JSONL file named by --fixtures was not found",
    fix: "pass a JudgeFixture JSONL file such as eval-suites/judges/<judge>.fixtures.jsonl",
  },
  {
    code: "eval.fixtures-invalid",
    kind: "usage",
    means: "the --fixtures file is not valid JudgeFixture JSONL",
    fix: "fix the invalid line named in the error",
  },
  {
    code: "eval.calibrate-no-judged",
    kind: "eval-blocked",
    means:
      "a run or trace passed to agboss eval calibrate --live has no recorded judge inputs (missing EvalRunResult.judged, compacted payload, or verdict-only score-traces file)",
    fix: "re-run with --report to capture judged snapshots, or pass an agboss executions export file for --live --traces",
  },
  {
    code: "eval.percentile-regressed",
    kind: "quality",
    means:
      "an eval gate's p95 latency or spend per case went past its maxLatencyP95IncreasePct / maxCostP95IncreasePct against the suite's baseline (#1550)",
    fix: "find what made the suite slower or dearer, or move the baseline with agboss eval run --save-baseline once it is intended",
  },
  {
    code: "stats.unreadable",
    kind: "usage",
    means:
      "a --stats file is none of an agboss executions stats file, an executions export JSONL or an eval baseline or run artifact",
    fix: "write one with agboss executions stats --output <file>",
  },
];
