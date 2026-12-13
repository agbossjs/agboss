/** What `agboss help eval shadow-replay` says beyond the options (#1477, #1494). */
import type { Category, CommandDoc } from "./command-spec.js";
import { EXIT } from "./command-spec.js";

export const EVAL_SHADOW_DOCS: {
  readonly "shadow-replay": CommandDoc & { readonly category: Category };
} = {
  "shadow-replay": {
    layer: "eval",
    interactive: "headless",
    category: "Production Flywheel",
    description:
      "Replays kept production executions — an agboss executions export (--records) or, read-only, the live history (--tenant, --all-tenants) — through a candidate build (--profile) before a cutover, without firing a single live tool, MCP call, knowledge-base fetch, action, A2A request, channel message or database write: every frozen boundary answers from a cassette of what that execution did — the guarantee: its own code never runs, and a call it never made with those arguments halts the replay as diverged-boundary — and, as defence in depth for stray calls of unfrozen code, only a @ModelProvider's own requests reach the network (an in-process guard of HTTP, sockets, DNS, UDP, child processes and workers; anything else is diverged-boundary, eval.network-blocked), the stores are in memory, the business clock is pinned at the execution's start, and masked PII is replaced by deterministic surrogates under the project's salt (never the production key). Each replay is matched, route-changed, diverged-boundary, new-pause, missing-pause, new-error or resolved-error; the report adds the shifts by route and by start and production's cost, tokens and latency against the candidate's — structure only, no input, output or argument. With --judges the eval suites' judges of each replayed start score production's output and the candidate's where both finished (a side that did not finish, a judge that throws or does not judge the finish is no verdict, never a pass), and the report's judges gives each judge's pass rate on both sides and the delta — verdicts only, never a reason. Compacted, running, operator-stopped executions and starts the candidate lacks are skipped and counted. A cap is required: --max-spend or --max-tokens (exit 2 without one); reaching it before every selected execution ran is exit 8.",
    examples: [
      {
        command:
          "agboss eval shadow-replay --records traces.jsonl --profile gemini-flash --max-spend 1.00 --json",
      },
      {
        command:
          "agboss eval shadow-replay --tenant acme --since 7d --sample 0.2 --profile candidate --max-tokens 400000 --report runs/shadow.json",
        description: "a fifth of a week of one tenant's traffic, read-only from the live history",
      },
      {
        command:
          "agboss eval shadow-replay --records traces.jsonl --profile candidate --judges --max-spend 2 --report runs/shadow.json",
        description:
          "with the eval suites' judges on both sides: each judge's pass rate on production's output against the candidate's",
      },
      {
        command:
          "agboss eval shadow-replay --all-tenants --workflow refunds-workflow --limit 500 --concurrency 4 --max-spend 5",
      },
    ],
    cost: "llm",
    network: "optional",
    mutates: "read-only",
    exitCodes: [EXIT.ok, EXIT.usage, EXIT.language, EXIT.blocked],
    environmentVariables: [
      {
        name: "OPENROUTER_API_KEY",
        description: "the key of the model provider the candidate's profile uses",
      },
    ],
    seeAlso: ["agboss executions export", "agboss eval matrix", "agboss eval score-traces"],
  },
};
