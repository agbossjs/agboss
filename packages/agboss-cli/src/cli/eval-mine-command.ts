import type { CommandSpec } from "./command-spec.js";
import { EVAL_TRUST_DOCS } from "./eval-trust-docs.js";
import { APPLICATION, flag, PROFILE, text } from "./options.js";

/** `agboss eval mine-traces` (#1030): its schema. */
export const EVAL_MINE_SUBCOMMANDS: Readonly<Record<string, CommandSpec>> = {
  "mine-traces": {
    ...EVAL_TRUST_DOCS["mine-traces"],
    summary:
      "kept executions mined at $0 — live from the history or offline from an executions export — into five buckets (judge-human disagreements, negative feedback, tool-approval declines and edits, incidents, abandoned threads); structure only: counts, clusters, component names, codes and a sample's execution id, free text of production only with --show-text, in envelopes that name their origin",
    usage:
      "agboss eval mine-traces (--tenant <id> | --all-tenants | --records <export.jsonl>) [--workflow <name>] [--since <ISO|duration>] [--until <ISO>] [--limit <N>] [--include-running] [--show-text] [--promote-drafts [--suite <name>] [--out <file>]] [--export-judge-labels <labels.jsonl>] [--json]",
    options: [
      text("tenant", "<id>", "the tenant whose history is read"),
      flag("all-tenants", "every tenant's history (instead of --tenant)"),
      text(
        "records",
        "<export.jsonl>",
        "read an `agboss executions export` file instead of the live history: no credentials needed",
      ),
      text("workflow", "<name>", "only the executions of this workflow"),
      text(
        "since",
        "<ISO|duration>",
        "only executions started after this ISO 8601 time, or this long ago (7d, 12h; default 30d)",
      ),
      text("until", "<ISO>", "only executions started before this ISO 8601 time"),
      text("limit", "<N>", "at most this many clusters per bucket in the output (default 20)"),
      flag(
        "include-running",
        "also the header rows of executions still running (left out by default)",
      ),
      flag(
        "show-text",
        "show the free text of each sample (its input, people's comments and tags) — each piece inside an envelope marked untrusted and as coming from production; never without it",
      ),
      flag(
        "promote-drafts",
        "write a draft per cluster to a drafts file (provenance on each, no production text unless --show-text): never an approved case",
      ),
      text(
        "suite",
        "<name>",
        "with --promote-drafts: the suite the drafts are for (default <workflow>-mined)",
      ),
      text(
        "out",
        "<file>",
        "with --promote-drafts: the drafts file (default <suite>.eval-drafts.json)",
      ),
      text(
        "export-judge-labels",
        "<labels.jsonl>",
        "write the judge-human disagreements, pseudonymized (no text, no execution id), one JSON line each",
      ),
      APPLICATION,
      PROFILE,
    ],
  },
};
