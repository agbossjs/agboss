import type { CommandSpec } from "./command-spec.js";
import { EVAL_DOCS } from "./eval-docs.js";
import { APPLICATION, flag, PROFILE, text } from "./options.js";

/** `agboss eval seed-judge` (#871, decision 96). */
export const EVAL_SEED_JUDGE_SUBCOMMAND: Readonly<Record<string, CommandSpec>> = {
  "seed-judge": {
    ...EVAL_DOCS["seed-judge"],
    summary:
      "draft fixtures for a model judge, written by a generator model beside the suite (judges/<judge>.fixture-drafts.jsonl): 10 mustPass, 10 mustFail, 10 adversarial (3+3+3 with --bootstrap); drafts only, a person reads and signs them with eval approve",
    usage:
      "agboss eval seed-judge <Judge> [--model <id>] [--provider <name>] [--bootstrap] [--max-spend <usd>] [--application <path>] [--profile <list>] [--json]",
    positionals: "<Judge>",
    options: [
      text(
        "model",
        "<id>",
        "the generator model (default: the judge's own, with [judge.same-model-family])",
      ),
      text(
        "provider",
        "<name>",
        "the generator's model provider (default: the judge's, else the application's)",
      ),
      flag("bootstrap", "3 + 3 + 3 fixtures instead of 10 + 10 + 10"),
      text("max-spend", "<usd>", "no generator call once this much is spent"),
      APPLICATION,
      PROFILE,
    ],
  },
};
