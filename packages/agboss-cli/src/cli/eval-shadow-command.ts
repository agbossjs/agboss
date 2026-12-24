import type { CommandSpec } from "./command-spec.js";
import { EVAL_DOCS } from "./eval-docs.js";
import { APPLICATION, PROFILE, flag, text } from "./options.js";

/** `agboss eval shadow-replay` (#1477). */
export const EVAL_SHADOW_SUBCOMMAND: Readonly<Record<string, CommandSpec>> = {
  "shadow-replay": {
    ...EVAL_DOCS["shadow-replay"],
    summary:
      "kept production executions replayed through a candidate build in a frozen world — no live tool, webhook, write or message; only the model calls are real — each classified as matched, route-changed, diverged-boundary, new-pause, missing-pause, new-error or resolved-error, with cost, tokens and latency against production (a cap is required; exit 8 when it stops the replay)",
    usage:
      "agboss eval shadow-replay [--profile <candidate>] (--records <export.jsonl> | --tenant <id> | --all-tenants) [--workflow <name>] [--since <ISO|duration>] [--until <ISO>] [--limit <N>] [--sample <0..1>] [--concurrency <N>] (--max-spend <usd> | --max-tokens <n>) [--report <file.json>] [--judges] [--application <path>] [--json]",
    options: [
      text(
        "records",
        "<export.jsonl>",
        "replay an agboss executions export instead of the live history: no credentials needed to read it",
      ),
      text("tenant", "<id>", "the tenant whose live history is read (read-only)"),
      flag("all-tenants", "every tenant's live history (instead of --tenant)"),
      text("workflow", "<name>", "only the executions of this workflow"),
      text(
        "since",
        "<ISO|duration>",
        "only executions started after this ISO 8601 time, or this long ago (7d, 12h); the live history's last 30 days by default, an export's whole window",
      ),
      text("until", "<ISO>", "only executions started before this ISO 8601 time"),
      text(
        "limit",
        "<N>",
        "at most this many executions are replayed, oldest start first (default 100)",
      ),
      text(
        "sample",
        "<0..1>",
        "the share of the executions replayed (default 1: all of them; the same ones on every run)",
      ),
      text("concurrency", "<N>", "how many executions are replayed at once (default 1)"),
      text(
        "max-spend",
        "<usd>",
        "what the candidate's model calls may cost in all; once reached no replay starts and the command ends with exit 8 (this or --max-tokens is required)",
      ),
      text(
        "max-tokens",
        "<n>",
        "the same cap in tokens — an unpriced provider never reaches a spend cap",
      ),
      text(
        "report",
        "<file.json>",
        "write the report (agboss.shadow-replay: the breakdown, the shifts and every replay as structure) to this file",
        { writes: true },
      ),
      flag(
        "judges",
        "also run the eval suites' judges of each replayed start on production's output and on the candidate's (both sides must finish; their model calls count against the cap): the report's judges gives each judge's pass rate on both sides and the delta",
      ),
      APPLICATION,
      {
        ...PROFILE,
        help: "the candidate: the profiles of src/config/<name>.config.ts|yaml it is built with (one name, or a,b / a+b; default dev)",
      },
    ],
  },
};
