/** What `agboss help eval <verb>` says beyond the options (#1494): the documentation of each eval verb, by verb. */
import type { Category, CommandDoc, ExitCodeDoc } from "./command-spec.js";
import { EXIT } from "./command-spec.js";
import { EVAL_EVOLVE_DOCS } from "./eval-evolve-docs.js";
import { EVAL_MATRIX_DOCS } from "./eval-matrix-docs.js";
import { EVAL_SHADOW_DOCS } from "./eval-shadow-docs.js";
import { EVAL_TRIAGE_DOCS } from "./eval-triage-docs.js";

/** A verb's documentation and the group `agboss help eval` lists it under. */
export type EvalVerbDoc = CommandDoc & { readonly category: Category };

/** A command that signs: no touch possible is a usage error with the command to hand to a person. */
export const SIGNING_EXITS: readonly [ExitCodeDoc, ...ExitCodeDoc[]] = [
  EXIT.ok,
  {
    code: 2,
    meaning:
      "usage, or a hardware key is required and nobody can touch one here (usage.human-touch-required)",
  },
  EXIT.language,
];

/** What `agboss help eval` says of the group. */
export const EVAL_GROUP_DESCRIPTION =
  "Eval suites on the application and everything around them: plan and run them against baselines, inspect saved runs, calibrate judges against people's labels, draft and review cases, sign what waits (hardware key where the project requires one), mine the kept executions. help eval lists the verbs by group.";

const EVAL_BASE = { layer: "eval", interactive: "headless" } as const;

export const EVAL_DOCS = {
  ...EVAL_EVOLVE_DOCS,
  ...EVAL_MATRIX_DOCS,
  ...EVAL_SHADOW_DOCS,
  ...EVAL_TRIAGE_DOCS,
  run: {
    ...EVAL_BASE,
    category: "Run & Compare",
    description:
      "Runs the cases of an @EvalSuite up to --runs times each on the application: a fast gate stops a case at its first failure, --mode stability runs every planned run and variant. Prints pass@k and pass^k, compares with the suite's baseline (exit 5 when a case regressed) and stops at --max-spend or --max-tokens (exit 8). A failed run whose trace shows a tool spin (the same call three times in an agent visit, or one tool failing four times in a row) gets a line naming loopPolicy and spinDetected / findings in the JSON — advice, no exit code of its own. May call models: set the limits.",
    examples: [
      { command: "agboss eval run --suite refunds-eval-suite --json" },
      {
        command: "agboss eval run --affected main --max-spend 2 --max-tokens 400000 --json",
        description: "what a change can have touched",
      },
      { command: "agboss eval run --all --mode stability --runs 3 --report runs/ --json" },
    ],
    cost: "llm",
    network: "optional",
    mutates: "writes-repo",
    exitCodes: [EXIT.ok, EXIT.usage, EXIT.language, EXIT.quality, EXIT.blocked],
    environmentVariables: [
      {
        name: "OPENROUTER_API_KEY",
        description: "the key of the model provider the suite's application uses",
      },
    ],
    seeAlso: ["agboss eval plan", "agboss eval show <run.json>", "agboss gate run <trigger>"],
  },
  plan: {
    ...EVAL_BASE,
    category: "Inspect & Plan",
    description:
      "What eval run would do, at $0: the suites it would run and why each affected one is, the runs, variants and model judge calls, and what the baselines say they cost. Nothing runs and no key is needed.",
    examples: [
      { command: "agboss eval plan --affected main --json" },
      { command: "agboss eval plan --all --mode stability --runs 3 --json" },
    ],
    cost: "free",
    network: "offline",
    mutates: "read-only",
    exitCodes: [EXIT.ok, EXIT.usage, EXIT.language],
    seeAlso: ["agboss eval run", "agboss gate run <trigger>"],
  },
  status: {
    ...EVAL_BASE,
    category: "Inspect & Plan",
    description:
      "Where the project's evaluation stands, at $0: the CLI, @agboss/core and skills versions, whether the application checks, one entry per suite (kind, cases, whether its baseline is there and still measured against what the project is now, and why not), what waits for a signature, the drafts, the size of the derived cache (and whether git tracks it) and the exact next command. Reads the project; nothing runs and no key is needed.",
    examples: [
      { command: "agboss eval status" },
      { command: "agboss eval status --profile staging --json" },
    ],
    cost: "free",
    network: "offline",
    mutates: "read-only",
    exitCodes: [EXIT.ok, EXIT.usage, EXIT.language],
    seeAlso: ["agboss eval plan", "agboss eval review", "agboss gate check <trigger>"],
  },
  coverage: {
    ...EVAL_BASE,
    category: "Inspect & Plan",
    description:
      "Which nodes of the workflow graph an approved case ran live and checked, by the union of the workflow suites and the suites of one node. Declared, live, asserted and replayed visits are told apart: a draft, a stale item, a retired case or a replayed visit is never coverage. Per node: spend, tokens, latency percentiles, retries and the pass rate of each cohort; per router: the branches nothing resolves. --no-blind-nodes is the gate. Reads the project, the approval ledger and the suites' baselines (or --reports): nothing runs and no key is needed.",
    examples: [
      { command: "agboss eval coverage --all --no-blind-nodes --json" },
      { command: "agboss eval coverage --workflow refunds-workflow --html coverage.html" },
      { command: "agboss eval coverage --reports 'runs/*.json' --json" },
    ],
    cost: "free",
    network: "offline",
    mutates: "writes-repo",
    exitCodes: [EXIT.ok, EXIT.usage, EXIT.language, EXIT.gate],
    seeAlso: ["agboss eval review", "agboss eval plan", "agboss eval ui"],
  },
  "prune-cache": {
    ...EVAL_BASE,
    category: "Maintenance",
    description:
      "The flat, one-level cleanup of the derived caches: the judge gate's verdicts in .agboss/eval-cache/ and a named replay-cache folder lose the files older than --max-age (default 7d), then the oldest until the folder fits --max-size. Regular files directly in the folder only: never a link, never a folder below, never anything outside. At $0: no application, no key.",
    examples: [
      { command: "agboss eval prune-cache --json" },
      {
        command:
          "agboss eval prune-cache --max-age 3d --max-size 200 --replay-cache .agboss/replay",
      },
    ],
    cost: "free",
    network: "offline",
    mutates: "writes-state",
    exitCodes: [EXIT.ok, EXIT.usage],
    seeAlso: ["agboss eval run", "agboss eval plan"],
  },
  show: {
    ...EVAL_BASE,
    category: "Inspect & Plan",
    description:
      "Reads a saved run artifact and prints its table; with --html it writes the report as one self-contained page. Nothing runs.",
    examples: [
      { command: "agboss eval show runs/refunds-eval-suite.json --json" },
      { command: "agboss eval show runs/refunds-eval-suite.json --html report.html" },
    ],
    cost: "free",
    network: "offline",
    mutates: "writes-repo",
    exitCodes: [EXIT.ok, EXIT.usage],
    seeAlso: ["agboss eval run", "agboss eval calibrate --report <run.json>"],
  },
  ui: {
    ...EVAL_BASE,
    interactive: "tty-optional",
    category: "Inspect & Plan",
    description:
      "Serves a folder of run artifacts on 127.0.0.1 behind a token printed at start: the runs, each run's report, the labels and kappa, a run saved as a golden case. Writes labels where you label. Requires a terminal unless --headless is given. Stops on SIGINT.",
    examples: [{ command: "agboss eval ui --dir .agboss/eval --port 4317" }],
    cost: "free",
    network: "offline",
    mutates: "writes-repo",
    exitCodes: [EXIT.ok, EXIT.usage],
    seeAlso: ["agboss eval calibrate --report <run.json>", "agboss eval show <run.json>"],
  },
  seed: {
    ...EVAL_BASE,
    category: "Bootstrap & Review",
    description:
      "Drafts cases for a suite of one node at $0: what a VCR cassette observed and inputs the DTO accepts at its bounds, written beside the suite as <suite>.eval-drafts.json. A draft gates nothing until a person approves it.",
    examples: [
      { command: "agboss eval seed --suite refund-tool-eval-suite --count 5 --json" },
      { command: "agboss eval seed --from-cassette tests/refund.cassette.json --json" },
    ],
    cost: "free",
    network: "offline",
    mutates: "writes-repo",
    exitCodes: [EXIT.ok, EXIT.usage, EXIT.language],
    seeAlso: ["agboss eval review", "agboss eval approve"],
  },
  "extract-cases": {
    ...EVAL_BASE,
    category: "Bootstrap & Review",
    description:
      "Writes the cases written in a suite's source as a JSONL dataset (one case a line, cases/<suite>.jsonl beside the suite) to graduate a suite that has grown: you then name it with casesFrom and drop the cases from the .ts, which this command never edits. A case that holds a class, a function or a hook stays in the source and is listed. Moving a case between source and dataset changes no signature.",
    examples: [{ command: "agboss eval extract-cases --suite refunds-eval-suite --json" }],
    cost: "free",
    network: "offline",
    mutates: "writes-repo",
    exitCodes: [EXIT.ok, EXIT.usage, EXIT.language],
    seeAlso: ["agboss eval seed", "agboss eval approve"],
  },
  "seed-judge": {
    ...EVAL_BASE,
    category: "Bootstrap & Review",
    description:
      "Drafts fixtures for a model judge: 10 mustPass, 10 mustFail and 10 adversarial (3+3+3 with --bootstrap), written by a generator model beside the suite as judges/<judge>.fixture-drafts.jsonl. They are drafts a person reads and signs with eval approve; nothing the generator wrote is trusted by a gate.",
    examples: [
      { command: "agboss eval seed-judge polite-judge --bootstrap --max-spend 0.5 --json" },
      { command: "agboss eval seed-judge polite-judge --model anthropic/claude-sonnet-5" },
    ],
    cost: "llm",
    network: "online",
    mutates: "writes-repo",
    exitCodes: [EXIT.ok, EXIT.usage, EXIT.language],
    seeAlso: ["agboss eval review", "agboss eval approve"],
  },
} as const satisfies Record<string, EvalVerbDoc>;
