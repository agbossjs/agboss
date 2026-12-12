/** The documentation of the eval verbs that review, sign, inspect and mine (#1494); the others are in `eval-docs.ts`. */
import type { EvalVerbDoc } from "./eval-docs.js";
import { SIGNING_EXITS } from "./eval-docs.js";
import { EXIT } from "./command-spec.js";

const EVAL_BASE = { layer: "eval", interactive: "headless" } as const;

export const EVAL_TRUST_DOCS = {
  review: {
    ...EVAL_BASE,
    interactive: "tty-optional",
    category: "Bootstrap & Review",
    description:
      "What waits for a signature, each distinct change once with its count and since when. With --list it is the read-only structured view for a script or an agent (one page: use --limit and --cursor); without it the review is for a person at a terminal, and a shell with none exits 2 with usage.tty-required. Nothing is signed.",
    examples: [
      {
        command: "agboss eval review --list --limit 20 --json",
        description: "one page, for an agent",
      },
      {
        command:
          "agboss eval review --suite refunds-eval-suite --list --cursor case:refunds-eval-suite/a --json",
      },
    ],
    cost: "free",
    network: "offline",
    mutates: "read-only",
    exitCodes: [EXIT.ok, EXIT.usage, EXIT.language],
    seeAlso: ["agboss eval approve", "agboss eval surfaces"],
  },
  approve: {
    ...EVAL_BASE,
    interactive: "tty-optional",
    humanOnly: true,
    category: "Bootstrap & Review",
    description:
      "Signs what waits: one batch, one touch of the key, appended to eval/approvals.jsonl after each distinct change is shown with its count; a change of what is right (expected, expectedStatus, tools, pauses, retrieval, judges, variants, cohorts, a suite's runs and thresholds) is read from the parts that moved, never from --kind, and is signed only with --intent <workflow>/<id>, an approved intent change whose scope covers the cases and which names no invariant; with --baseline <suite> --until <date> --reason it signs a time-boxed waiver of that suite's baseline instead, recorded at the anchor's metrics. In a project that requires a hardware key it needs a person to touch it: in a shell with none it stops at once with usage.human-touch-required and the command to hand to a person.",
    examples: [
      {
        command:
          "agboss eval approve --key ~/.ssh/agboss_sk --suite refunds-eval-suite --case stale-refund-01",
      },
      {
        command:
          "agboss eval approve --key ~/.ssh/agboss_sk --kind calibration --reason relabelled",
      },
      {
        command:
          "agboss eval approve --key ~/.ssh/agboss_sk --item case:refunds-eval-suite/big-refund --intent refunds/no-manager-needed",
        description:
          "a change of what is right (an expectation, a tool assertion, a threshold) is signed under an intent change that is itself signed and covers the case",
      },
      {
        command:
          'agboss eval approve --baseline refunds-eval-suite --until 2027-01-31 --reason "the model got dearer" --key ~/.ssh/agboss_sk',
        description:
          "a time-boxed waiver of the suite's baseline, recorded at the anchor's metrics",
      },
    ],
    cost: "free",
    network: "offline",
    mutates: "writes-repo",
    exitCodes: SIGNING_EXITS,
    seeAlso: ["agboss eval review", "agboss signers list"],
  },
  deprecate: {
    ...EVAL_BASE,
    interactive: "tty-optional",
    humanOnly: true,
    category: "Bootstrap & Review",
    description:
      "Retires items on purpose with a signed retirement record, so a removed case, suite or judge is not reported as orphaned. A case or a suite's policy is retired under --intent <workflow>/<id> (an approved intent change that covers it, never over an invariant); an invariant is retired with --invariant --reason <why>, under no intent change. Needs a person to touch the key where the project requires hardware (usage.human-touch-required elsewhere).",
    examples: [
      {
        command:
          "agboss eval deprecate --case refunds-eval-suite/stale-refund-01 --reason superseded --key ~/.ssh/agboss_sk",
      },
    ],
    cost: "free",
    network: "offline",
    mutates: "writes-repo",
    exitCodes: SIGNING_EXITS,
    seeAlso: ["agboss eval review", "agboss eval approve"],
  },
  surfaces: {
    ...EVAL_BASE,
    category: "Inspect & Plan",
    description:
      "Every protected surface of the project, what a signature would cover: each case, suite policy, judge and the project's policy, with the parts of its surface and its hash. Nothing runs and no key is needed.",
    examples: [
      { command: "agboss eval surfaces --all --json" },
      { command: "agboss eval surfaces --policy --json" },
    ],
    cost: "free",
    network: "offline",
    mutates: "read-only",
    exitCodes: [EXIT.ok, EXIT.usage, EXIT.language],
    seeAlso: ["agboss eval review", "agboss eval approve"],
  },
  "mine-traces": {
    ...EVAL_BASE,
    category: "Production Flywheel",
    description:
      "Mines the kept executions at $0, live from the history or offline from an executions export, into five buckets: judge-human disagreements, negative feedback, tool-approval declines and edits, incidents, abandoned threads. Structure only: counts, clusters, component names, codes; free text of production only with --show-text. --promote-drafts writes a draft per cluster, never an approved case; --propose-intents writes a draft intent change per cohort that agrees in direction, never signed. Each record's tool calls are read for tool spins (#1525): the same call three times in an agent visit, back to back or between other calls, or one tool failing four times in a row is agent.tool-spin — spinDetected and findings in the JSON, a line naming loopPolicy, never the arguments.",
    examples: [
      { command: "agboss eval mine-traces --records exports/week-12.jsonl --json" },
      { command: "agboss eval mine-traces --tenant acme --since 7d --limit 10 --json" },
    ],
    cost: "free",
    network: "optional",
    mutates: "writes-repo",
    exitCodes: [EXIT.ok, EXIT.usage, EXIT.language],
    seeAlso: ["agboss executions export", "agboss eval seed", "agboss eval review"],
  },
  "find-provenance": {
    ...EVAL_BASE,
    category: "Production Flywheel",
    description:
      "Finds the files of the project that name an execution, a thread or a tenant an erasure reached: the eval cases and drafts promoted from production executions keep a reference to the execution they came from. Reads the ids given (--execution, --thread, --tenant) or the manifest an `agboss erase` request wrote with its manifest option (--from-file), and looks through the project's tracked files; prints the file, the line and the id, never a line's text. A promoted case holds synthetic surrogates, not the person's data (#885): the command tells where the reference is, the project decides to keep or drop it. The runtime never reads git.",
    examples: [
      { command: "agboss eval find-provenance --execution 0c1f2e,3a4b5c --json" },
      { command: "agboss eval find-provenance --from-file erased-acme.jsonl --json" },
    ],
    cost: "free",
    network: "offline",
    mutates: "read-only",
    exitCodes: [EXIT.ok, EXIT.usage, EXIT.language],
    seeAlso: ["agboss erase owner", "agboss eval mine-traces", "agboss eval seed"],
  },
  "score-traces": {
    ...EVAL_BASE,
    category: "Production Flywheel",
    description:
      "Scores the kept executions against the checks of the @EvalSuites, live from the history or offline from an executions export, without re-running a model: the suite's tools expectations and its code judges at $0 on every execution; a model judge only on the --sample of executions, only under --max-spend or --max-tokens, and only through the Judge Gate (an unreliable judge stops the command, exit 8). Structure only; the reason a check failed is shown with --show-text, in an envelope marked untrusted. --mark-anomalies, on the live history, marks an execution that failed a check so a payload compaction never strips it. Each scored execution is read for tool spins too (#1525): spinDetected, findings and spinExecutions in the JSON, a line naming loopPolicy, and with --mark-anomalies the mark agent.tool-spin.",
    examples: [
      { command: "agboss eval score-traces --records exports/week-12.jsonl --json" },
      {
        command:
          "agboss eval score-traces --suite refunds-eval-suite --tenant acme --since 24h --max-spend 2 --sample 0.2 --mark-anomalies",
      },
    ],
    cost: "llm",
    network: "optional",
    mutates: "writes-repo",
    exitCodes: [EXIT.ok, EXIT.usage, EXIT.language, EXIT.blocked],
    seeAlso: ["agboss executions export", "agboss eval mine-traces", "agboss eval calibrate"],
  },
} as const satisfies Record<string, EvalVerbDoc>;
