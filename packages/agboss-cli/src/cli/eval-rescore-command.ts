import { EXIT } from "./command-spec.js";
import type { CommandSpec } from "./command-spec.js";
import { APPLICATION, flag, PROFILE, text } from "./options.js";

/** `agboss eval rescore-baseline` (#871, decisions 96 and 107). */
export const EVAL_RESCORE_SUBCOMMAND: Readonly<Record<string, CommandSpec>> = {
  "rescore-baseline": {
    layer: "eval",
    interactive: "headless",
    category: "Judges & Calibration",
    description:
      "Scores a baseline again after a judge changed, with no agent run: the judges whose surface moved judge again what they were shown in the saved run (its judged record), taking each new verdict from the replay cache and, only with --fill-missing, from the judge's own model within --max-spend and --max-tokens. Refuses a run or a cache the replay rules do not trust (a stale artifact, an unattested cache on a pull request) and a baseline where more than the judges changed. Nothing is written without --save-baseline.",
    examples: [
      { command: "agboss eval rescore-baseline --from-run runs/refunds-eval-suite.json --json" },
      {
        command:
          "agboss eval rescore-baseline --from-run runs/refunds-eval-suite.json --fill-missing --max-spend 1 --save-baseline",
      },
    ],
    cost: "llm",
    network: "optional",
    mutates: "writes-repo",
    exitCodes: [EXIT.ok, EXIT.usage, EXIT.quality, EXIT.blocked],
    seeAlso: ["agboss eval status", "agboss eval run", "agboss eval calibrate"],
    summary:
      "a baseline scored again by the judges that changed, on what they were shown in a saved run — no agent runs; new verdicts from the replay cache, or from the judges' models with --fill-missing",
    usage:
      "agboss eval rescore-baseline --from-run <run.json> [--from-cache <dir>] [--fill-missing] [--save-baseline [<file.json>]] [--max-spend <usd>] [--max-tokens <n>] [--baseline-dir <dir>] [--application <path>] [--profile <list>] [--json]",
    options: [
      text(
        "from-run",
        "<run.json>",
        "the run artifact the baseline was measured on: it keeps what each judge was shown",
      ),
      text(
        "from-cache",
        "<dir>",
        "the replay cache folder the new verdicts are looked up in (default .agboss/eval-cache)",
      ),
      flag(
        "fill-missing",
        "ask the judges' models for the verdicts the cache does not have (needs the secrets; limited by --max-spend / --max-tokens)",
      ),
      text(
        "save-baseline",
        "[<file.json>]",
        "write the rescored measurement as the suite's baseline",
        { optionalValue: true },
      ),
      text("max-spend", "<usd>", "no model verdict once this much is spent"),
      text("max-tokens", "<n>", "the same limit in tokens"),
      text(
        "baseline-dir",
        "<dir>",
        "where the suites' baselines are (default eval-suites/baselines)",
      ),
      APPLICATION,
      PROFILE,
    ],
  },
};
