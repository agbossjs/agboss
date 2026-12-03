/** `agboss eval surfaces` (#1466): the trust model's subcommands of `eval`. */
import { APPLICATION, flag, text, type CommandSpec } from "./options.js";

export const EVAL_TRUST_SUBCOMMANDS: Readonly<Record<string, CommandSpec>> = {
  surfaces: {
    summary:
      "every protected surface of the project — what a signature would cover: each case, suite policy, judge and the project's policy, with the parts of its surface and its hash; nothing runs, no key",
    usage:
      "agboss eval surfaces [--suite <name> | --judge <name> | --policy | --all] [--json] [--application <path>]",
    options: [
      text("suite", "<name>", "only this suite's policy, cases and judges"),
      text("judge", "<name>", "only this judge's surface"),
      flag(
        "policy",
        "only the project's own policy (gates.yaml, scripts, runner, compiler options)",
      ),
      flag("all", "everything (the default)"),
      text(
        "project",
        "<dir>",
        "the project's root (default: the folder with the package.json above the application)",
      ),
      APPLICATION,
    ],
  },
};
