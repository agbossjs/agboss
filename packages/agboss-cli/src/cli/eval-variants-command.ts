import type { CommandSpec } from "./command-spec.js";
import { EVAL_DOCS } from "./eval-docs.js";
import { APPLICATION, PROFILE, text } from "./options.js";

/** `agboss eval variants` (#870 AC1, decision 107). */
export const EVAL_VARIANTS_SUBCOMMAND: Readonly<Record<string, CommandSpec>> = {
  variants: {
    ...EVAL_DOCS.variants,
    summary:
      "draft DTO-validated paraphrase and counterfactual variants with applicable VariantRelations, written beside the suite (<suite>.eval-drafts.json) without editing .eval-suite.ts",
    usage:
      "agboss eval variants [--suite <name>] [--case <name>] [--count <n>] [--model <id>] [--provider <name>] [--max-spend <usd>] [--max-tokens <n>] [--out <file>] [--application <path>] [--profile <list>] [--json]",
    options: [
      text("suite", "<name>", "the @EvalSuite to vary, by its full name; optional with one suite"),
      text(
        "case",
        "<name>",
        "vary only the named case(s); repeatable or comma-separated (default: every case)",
        { multiple: true },
      ),
      text("count", "<n>", "how many variants to request per case (default 3)"),
      text("model", "<id>", "the generator model (default: the application's default model)"),
      text(
        "provider",
        "<name>",
        "the generator's model provider (default: the suite's, else the application's)",
      ),
      text("max-spend", "<usd>", "stop calling the generator once this much is spent"),
      text("max-tokens", "<n>", "stop calling the generator once this many tokens are spent"),
      text(
        "out",
        "<file>",
        "write the drafts here (default <suite>.eval-drafts.json beside the suite)",
      ),
      APPLICATION,
      PROFILE,
    ],
  },
};
