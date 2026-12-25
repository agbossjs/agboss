import { EXIT } from "./command-spec.js";
import type { CommandDoc } from "./command-spec.js";
import type { Category } from "./command-spec.js";

/** What `agboss help eval diff | migrate-cases` says beyond the options (#1031). */
type EvolveDoc = CommandDoc & { readonly category: Category };

const EVAL_BASE = { layer: "eval", interactive: "headless" } as const;

export const EVAL_EVOLVE_DOCS = {
  "migrate-cases": {
    ...EVAL_BASE,
    category: "Bootstrap & Review",
    description:
      "Runs a script of yours over every record of the casesFrom datasets of a suite, a workflow or all suites and rewrites the datasets (JSONL lines it did not change stay byte for byte; YAML is written whole). It never signs and never keeps an approval over changed content: an item whose surface changed is stale until a person signs the batch with agboss eval approve, a renamed case is a new draft and the old one orphaned, a dropped case is orphaned until it is retired; a semantic change (expected, pauses, tools, judges, cohorts, ...) is signed under an approved intent change (#1449). With --holdout-only (for a custodian's workstation, #1468) it reads the verified hidden set pinned by holdoutReference from --holdout-store (or AGBOSS_HOLDOUT_STORE), runs --transform (or --rename / --rename-map), reports moved cases strictly by opaque id and any throw by error class name alone, and writes the unsigned migrated set (mode 0600) to --out for agboss holdout rotate. The ledger, the signers' registry and gates.yaml are sealed for the run: a script that touches one is undone and the migration refused. Cases written in a suite's source are listed and not rewritten (agboss eval extract-cases makes them a dataset). Reports name cases and fields, never a value. --dry-run writes nothing.",
    examples: [
      {
        command:
          "agboss eval migrate-cases --suite refunds-eval-suite --transform scripts/rename-field.ts --dry-run --json",
      },
      { command: "agboss eval migrate-cases --all --transform scripts/rename-field.ts --json" },
      {
        command:
          "agboss eval migrate-cases --suite refunds-eval-suite --holdout-only --transform scripts/rename-field.ts --out ../custody/refunds-v2.jsonl --json",
      },
    ],
    cost: "free",
    network: "offline",
    mutates: "writes-repo",
    exitCodes: [EXIT.ok, EXIT.usage, EXIT.language, EXIT.blocked],
    environmentVariables: [
      {
        name: "AGBOSS_HOLDOUT_STORE",
        description: "the holdout store for --holdout-only: a directory outside the working tree",
      },
      {
        name: "AGBOSS_HOLDOUT_CHECKPOINT",
        description: "<seq>:<recordId> of the holdout chain's head, pinned outside the store",
      },
    ],
    seeAlso: [
      "agboss eval extract-cases",
      "agboss eval review",
      "agboss eval approve",
      "agboss holdout rotate",
    ],
  },
  diff: {
    ...EVAL_BASE,
    category: "Run & Compare",
    description:
      "Compares two saved runs or compact baselines of one suite at the workflow's boundary (WorkflowStart to WorkflowFinish), so a refactoring that split or merged graph nodes still compares: each case by name, the pass rate of each cohort (an invariant may not fall), the cost, tokens, latency p50 and p95 and retry rate of the whole. Exit 5 when a case, a cohort or a Pareto budget regressed. With --base-snapshot (agboss describe --json, or agboss snapshots export, which counts the executions resting at each point) and --candidate-snapshot (agboss describe --json) it also says, for each point where an execution of the base build rests, whether the candidate build can continue it (the relation of ADR-0043, never a hash), by node and field, never a value. Reads files only: no application, no model.",
    examples: [
      { command: "agboss eval diff runs/before.json runs/after.json --json" },
      {
        command:
          "agboss eval diff runs/before.json runs/after.json --base-snapshot live.json --candidate-snapshot candidate.json --json",
      },
    ],
    cost: "free",
    network: "offline",
    mutates: "read-only",
    exitCodes: [EXIT.ok, EXIT.usage, EXIT.quality],
    seeAlso: [
      "agboss eval show <run.json>",
      "agboss snapshots export",
      "agboss check --against <path>",
    ],
  },
  variants: {
    ...EVAL_BASE,
    category: "Bootstrap & Review",
    description:
      "Drafts DTO-validated paraphrase and counterfactual variants for the cases of an @EvalSuite, using only the VariantRelations applicable to the suite kind, written beside the suite as <suite>.eval-drafts.json without editing .eval-suite.ts. Stops calling the generator when --max-spend or --max-tokens is reached. Drafts gate nothing until copied into the suite and signed with eval approve.",
    examples: [
      {
        command:
          "agboss eval variants --suite refunds-eval-suite --count 3 --max-spend 0.50 --max-tokens 100000 --json",
      },
      {
        command:
          "agboss eval variants --suite refunds-eval-suite --case refund-within-policy --model anthropic/claude-sonnet-5 --provider anthropic --json",
      },
    ],
    cost: "llm",
    network: "online",
    mutates: "writes-repo",
    exitCodes: [EXIT.ok, EXIT.usage, EXIT.language],
    seeAlso: ["agboss eval seed", "agboss eval review", "agboss eval approve"],
  },
  calibrate: {
    ...EVAL_BASE,
    category: "Judges & Calibration",
    description:
      "Compares judges with people's labels across three modes: saved run artifacts (--report), production score-traces (--traces joined with EvalLabel or mine-traces disagreement exports), or live judge-only recalibration (--judge <name> --live against --report, --fixtures, or exported --traces at $0 agent cost, honoring --profile judge overrides and --max-spend / --max-tokens). Computes TPR, TNR, Cohen's kappa, confusion matrices and metric breakdowns.",
    examples: [
      { command: "agboss eval calibrate --report runs/refunds-eval-suite.json --json" },
      {
        command: "agboss eval calibrate --traces .agboss/scores.jsonl --labels eval/labels --json",
      },
      {
        command:
          "agboss eval calibrate --judge polite-judge --live --report runs/refunds-eval-suite.json --max-spend 0.50 --max-tokens 100000 --json",
      },
    ],
    cost: "llm",
    network: "optional",
    mutates: "read-only",
    exitCodes: [EXIT.ok, EXIT.usage, EXIT.language, EXIT.blocked],
    seeAlso: ["agboss eval ui", "agboss eval score-traces", "agboss eval rescore-baseline"],
  },
  certify: {
    ...EVAL_BASE,
    category: "Judges & Calibration",
    description:
      "Runs the strict Judge Gate (10 must-pass, 10 must-fail and 10 adversarial fixtures, the signed ones in a project that signs) over the model judges of a suite, each on its production provider and with the settings of the suite's workflow, and writes <judge>.<workflow>.json into --out for each judge found reliable: what scoreSample asks for before a judge scores kept runs. It always calls the models and reads no cached verdict. A judge's older certificate is removed before anything is checked, so a judge that is not reliable, a spend limit or a missing signature leaves none (exit 8, or 7 for fixtures nobody approved). Only a judge declared as @Judge({ model, prompt }) can be certified. agboss build and the start of the application hold the certificates against the judges.",
    examples: [
      {
        command:
          "agboss eval certify --suite refunds-eval-suite --out src/judges --max-spend 0.50 --json",
      },
    ],
    cost: "llm",
    network: "online",
    mutates: "writes-repo",
    exitCodes: [EXIT.ok, EXIT.usage, EXIT.language, EXIT.gate, EXIT.blocked],
    seeAlso: ["agboss eval calibrate", "agboss reflect score", "agboss build"],
  },
} as const satisfies Record<string, EvolveDoc>;
