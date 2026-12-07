/** `agboss eval plan` and the `--affected` option of `eval run` (#863). */
import type { CommandSpec } from "./command-spec.js";
import { EVAL_DOCS } from "./eval-docs.js";
import { REPLAY_OPTIONS } from "./eval-judge-gate-options.js";
import { APPLICATION, flag, PROFILE, text, type OptionSpec } from "./options.js";

/** `--affected [<base-ref>]`: only the suites a change can have touched. */
export const AFFECTED: OptionSpec = text(
  "affected",
  "[<base-ref>]",
  "only the suites a change can have touched: those whose baseline was measured against other surfaces (a case, the suite's policy and its target's code, a judge, the project's policy and its tsconfig), another @agboss/core or lockfile, or that the analyzer cannot prove unchanged (no baseline, a dynamic import). With a ref, each suite's baseline is read as that ref has it. A protected, release or schedule gate ignores it and runs every suite. Implies --all",
  { optionalValue: true },
);

/** `--trigger local`: a person's own run on a terminal. */
const TRIGGER_LOCAL: OptionSpec = text(
  "trigger",
  "<local>",
  "local: a person's own run on a terminal may trust the baselines in the working tree; any other run needs --affected <base-ref> and reads them from the ref",
  { choices: ["local"] },
);

export const EVAL_PLAN_SUBCOMMANDS: Readonly<Record<string, CommandSpec>> = {
  plan: {
    ...EVAL_DOCS.plan,
    summary:
      "what eval run would do, at $0: the suites it would run and why each affected one is, the runs, variants and model judge calls, and what the baselines say they cost — nothing runs, no key (--json: agboss.eval-plan)",
    usage:
      "agboss eval plan [--suite <name> | --all | --affected [<base-ref>]] [--tier <core|full>] [--mode <fast-gate|stability>] [--runs <k>] [--metamorphic | --no-metamorphic] [--replay-unchanged] [--no-replay-cache] [--baseline-dir <dir>] [--json] [--application <path>]",
    options: [
      text("suite", "<name>", "only this suite; optional with one suite"),
      flag("all", "every suite of the application (the default)"),
      AFFECTED,
      TRIGGER_LOCAL,
      text("tier", "<core|full>", "core plans the core cases, full (default) every case", {
        choices: ["core", "full"],
      }),
      text(
        "mode",
        "<fast-gate|stability>",
        "fast-gate (default) or stability: k runs of each case",
        { choices: ["fast-gate", "stability"] },
      ),
      text(
        "runs",
        "<k>",
        "how many times each case is planned to run (default: the suite's runs, else 1; 3 with --mode stability)",
      ),
      flag("metamorphic", "count each case's variants too; on by default with --mode stability"),
      flag("no-metamorphic", "with --mode stability: do not count the variants"),
      text(
        "baseline-dir",
        "<dir>",
        "where the suites' baselines are (default eval-suites/baselines)",
      ),
      ...REPLAY_OPTIONS,
      PROFILE,
      APPLICATION,
    ],
  },
  status: {
    ...EVAL_DOCS.status,
    summary:
      "where the project's evaluation stands, at $0: the CLI, core and skills versions, whether the application checks, each suite (cases, whether its baseline is there and fresh), what waits for a signature, the drafts, the derived cache and the exact next command (--json: agboss.eval-status)",
    usage:
      "agboss eval status [--profile <name>] [--baseline-dir <dir>] [--trigger local] [--json] [--application <path>]",
    options: [
      TRIGGER_LOCAL,
      text(
        "baseline-dir",
        "<dir>",
        "where the suites' baselines are (default eval-suites/baselines)",
      ),
      PROFILE,
      APPLICATION,
    ],
  },
  "prune-cache": {
    ...EVAL_DOCS["prune-cache"],
    summary:
      "remove old files of the derived caches — the judge gate's verdicts in .agboss/eval-cache/ and, when named, a replay cache's folder: flat, one level, at $0, no application and no key (--json: the files removed)",
    usage:
      "agboss eval prune-cache [--max-age <duration>] [--max-size <mb>] [--replay-cache <dir>] [--json]",
    options: [
      text("max-age", "<duration>", "remove files older than this: 30m, 24h, 7d, 2w (default 7d)"),
      text(
        "max-size",
        "<mb>",
        "then remove the oldest files of a folder until it holds at most this many megabytes",
      ),
      text("replay-cache", "<dir>", "also this folder, a replay cache"),
    ],
  },
};
