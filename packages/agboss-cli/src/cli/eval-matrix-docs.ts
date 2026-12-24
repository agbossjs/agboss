/** What `agboss help eval matrix` says beyond the options (#1476, #1494). */
import type { Category, CommandDoc } from "./command-spec.js";
import { EXIT } from "./command-spec.js";

export const EVAL_MATRIX_DOCS: { readonly matrix: CommandDoc & { readonly category: Category } } = {
  matrix: {
    layer: "eval",
    interactive: "headless",
    category: "Run & Compare",
    description:
      "Runs the same @EvalSuites under a base profile and one or more candidate profiles of src/config/ in one invocation (--profiles prod,candidate), every profile's suites on ONE spend cap (--max-spend, --max-tokens: profiles, suites, judges and variants together), and prints pass@k, pass^k, USD, tokens and latency p50 and p95 side by side with each candidate's Pareto standing against the first profile and its cohorts' pass rates. A candidate's run is never served from the base's replay cache: the cache is keyed by each profile's resolved models and prompts. The Judge Gate verifies every profile's judges on that profile's own models, its verdict cache off. A diagnostic, exit 0 with the regressions in comparisons (the policy that blocks is agboss gate run or agboss eval diff); nothing is saved as a baseline and no profile file is written. The cap reached ends the run with exit 8: a profile it cut short or never started is not compared. May call models: set the cap.",
    examples: [
      {
        command:
          "agboss eval matrix --profiles prod,claude-haiku,gemini-flash --all --max-spend 2.00 --json",
      },
      {
        command:
          "agboss eval matrix --profiles prod,cheaper --suite refunds-eval-suite --runs 3 --report runs/matrix.json",
        description: "pass^3 of one suite under two models",
      },
      {
        command:
          "agboss eval matrix --profiles prod,local --workflow refunds-workflow --max-tokens 400000",
      },
    ],
    cost: "llm",
    network: "optional",
    mutates: "writes-external",
    exitCodes: [EXIT.ok, EXIT.usage, EXIT.language, EXIT.blocked],
    environmentVariables: [
      {
        name: "OPENROUTER_API_KEY",
        description: "the key of the model provider the suite's application uses",
      },
    ],
    seeAlso: [
      "agboss eval run",
      "agboss eval diff <base.json> <candidate.json>",
      "agboss eval plan",
    ],
  },
};
