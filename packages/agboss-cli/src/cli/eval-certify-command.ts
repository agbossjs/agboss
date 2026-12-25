import type { CommandSpec } from "./command-spec.js";
import { EVAL_EVOLVE_DOCS } from "./eval-evolve-docs.js";
import { APPLICATION, PROFILE, text } from "./options.js";

/** `agboss eval certify` (#1664): the certificates of the judges that score production. */
export const EVAL_CERTIFY_SUBCOMMAND: Readonly<Record<string, CommandSpec>> = {
  certify: {
    ...EVAL_EVOLVE_DOCS.certify,
    summary:
      "the certificates a judge needs to score kept runs in production: the strict Judge Gate over the suite's judges, one file for each that is reliable",
    usage:
      "agboss eval certify --out <dir> [--suite <name>] [--max-spend <usd>] [--max-tokens <n>] [--application <path>] [--profile <list>] [--json]",
    options: [
      text(
        "suite",
        "<name>",
        "the @EvalSuite of the workflow whose runs the judges score, by its full name; optional with one suite",
      ),
      text(
        "out",
        "<dir>",
        "where <judge>.<workflow>.json is written (required); a judge's older one is removed first",
      ),
      text(
        "max-spend",
        "<usd>",
        "stop calling the judges once this much is spent; one asked in part is not certified (exit 8)",
      ),
      text("max-tokens", "<n>", "the same limit in tokens"),
      APPLICATION,
      PROFILE,
    ],
  },
};
