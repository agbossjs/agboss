import { flag, text, type OptionSpec } from "./options.js";

/** The options of `eval run` and `eval plan` that belong to the replay cache (#863). */
export const REPLAY_OPTIONS: readonly OptionSpec[] = [
  flag(
    "replay-unchanged",
    "take a run of a suite of one node and a model judge's verdict from .agboss/eval-cache/ when everything it rests on is unchanged (its code, prompt, model and endpoints, tools, knowledge bases, the @agboss/core and the lockfile, the case, the run's index): a cached entry is checked, never trusted by its file; a dependency that cannot be pinned runs live and says why. A person's own run only, for the policy's replayCacheTtl (24h when it names none); a pull request replays only an attested cache; a release, a schedule and a holdout run never",
  ),
  flag("no-replay-cache", "replay nothing, whatever the policy says"),
];

/** The options of `eval run` that belong to the Judge Gate (#871). */
export const JUDGE_GATE_OPTIONS: readonly OptionSpec[] = [
  flag(
    "skip-judge-gate",
    "do not verify the suite's model judges on their fixtures first: the run is unverified; refused with --save-baseline",
  ),
  text(
    "judge-gate-runs",
    "<k>",
    "how many times each fixture is run through a judge in the Judge Gate (default 1)",
  ),
  text(
    "judge-gate-ttl",
    "<duration>",
    "reuse a reliable Judge Gate verdict of the same judge surface for this long (30m, 24h, 7d; 0: never); default judgeGateTtl of gates.yaml, else 24h for a local run",
  ),
  text(
    "trigger",
    "<local>",
    "only `local` is accepted: a person's own run on a terminal may reuse a cached Judge Gate verdict; every other run reads and writes no cache",
    { choices: ["local"] },
  ),
];
