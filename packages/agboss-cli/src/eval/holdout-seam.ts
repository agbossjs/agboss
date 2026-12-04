import {
  canRunHoldout,
  evalSuiteOf,
  HoldoutRefusal,
  HoldoutUnavailableError,
  isHoldoutFresh,
  loadEvalSuites,
  readHoldoutState,
  type HoldoutCase,
  type PassRate,
} from "@agboss/core/internal";
import type { EvalRunReport } from "@agboss/core/eval";
import { applicationPathOf } from "../cli/application-path.js";
import { loadCliApplication } from "../cli/cli-application.js";
import { loadOptions, trustedEnvOf, type CommandContext } from "../cli/context.js";
import { CliError } from "../cli/errors.js";
import { readGatesPolicy, type Trigger } from "../cli/gates-policy.js";
import { accessOf, storeOf, unavailableOf, withRefusal } from "./holdout-access.js";
import { holdoutStage, type HoldoutSuiteRun } from "./holdout-stage.js";
import { rootOf } from "./surfaces-cli.js";

/**
 * The seam the `eval` stage of `gate run` asks the holdout through (#1468, decision 127; `gate-eval-holdout.ts`): `admit` before
 * any model is called, `run` after the visible suites passed. `admit` is whole here — the predicate, the store, the signed state,
 * and for the per-merge `protected` gate the age of the last hidden run (`holdoutMaxAge`). `run` takes the suites that pin a
 * `holdoutReference`, their visible pass rate from the stage's own reports, and a `HiddenRunner` — the stage's way of running the
 * suite's judges on the hidden cases it is handed, which returns only a count: with none wired, `run` refuses (fail closed).
 */

/** The ask the stage reads from the policy. */
export interface HoldoutSeamAsk {
  readonly trigger: Trigger;
  /** `holdout: true`: this gate runs the hidden cases. */
  readonly isRun: boolean;
  /** `holdoutMaxAge` in ms: the newest hidden run this gate accepts. */
  readonly maxAgeMs?: number;
}

/** Runs the hidden cases of `suite` with the suite's judges and says how many passed — never which. */
export type HiddenRunner = (
  context: CommandContext,
  suite: string,
  cases: readonly HoldoutCase[],
) => Promise<PassRate>;

/** The stage's two steps. */
export interface HoldoutSeam {
  readonly admit: (
    context: CommandContext,
    ask: HoldoutSeamAsk,
  ) => CliError | undefined | Promise<CliError | undefined>;
  readonly run: (
    context: CommandContext,
    ask: HoldoutSeamAsk,
    visible: readonly EvalRunReport[],
  ) => CliError | undefined | Promise<CliError | undefined>;
}

/** A suite's pass rate as the gate counts it: the cases that passed every run of theirs, over the cases that ran. */
export const passRateOf = (summary: {
  readonly cases: number;
  readonly passHatK: number;
}): PassRate => ({ passed: summary.passHatK, total: summary.cases });

/** The suites of the application that pin a hidden set. */
async function pinnedSuitesOf(context: CommandContext) {
  const loaded = await loadCliApplication(context);
  const found = await loadEvalSuites(loaded.application, loadOptions(context));
  return found.flatMap((one) => {
    const meta = evalSuiteOf(one.suite);
    return meta?.holdoutReference === undefined
      ? []
      : [
          {
            name: one.name,
            holdoutReference: meta.holdoutReference,
            ...(meta.holdoutBudget === undefined ? {} : { holdoutBudget: meta.holdoutBudget }),
            ...(meta.holdoutMaxGap === undefined ? {} : { holdoutMaxGap: meta.holdoutMaxGap }),
          },
        ];
  });
}

/** Whether the hidden set may be used here: throws the holdout's refusal, or returns. */
async function admitted(context: CommandContext, ask: HoldoutSeamAsk): Promise<void> {
  // before the registry, the key or the store: a laptop, a pull request or an unprotected ref reads nothing
  if (ask.isRun && !canRunHoldout(ask.trigger, trustedEnvOf(context.io)))
    throw new HoldoutUnavailableError({ reason: HoldoutRefusal.NotProtected });
  const root = rootOf(context, applicationPathOf(context).file);
  const state = await readHoldoutState(accessOf(context, root, storeOf(context)));
  if (ask.maxAgeMs === undefined || ask.isRun) return;
  const { maxAgeMs } = ask;
  const now = new Date();
  const stale = (await pinnedSuitesOf(context)).some(
    (one) =>
      !isHoldoutFresh(state, { suite: one.name, reference: one.holdoutReference }, maxAgeMs, now),
  );
  if (stale) throw new HoldoutUnavailableError({ reason: HoldoutRefusal.Stale });
}

/** The seam of the holdout, with the stage's way of running hidden cases (none: `run` refuses). */
export function holdoutSeamOf(hidden?: HiddenRunner): HoldoutSeam {
  return {
    admit: async (context, ask) => {
      try {
        await withRefusal(() => admitted(context, ask));
        return undefined;
      } catch (error) {
        if (error instanceof CliError) return error;
        throw error;
      }
    },
    run: async (context, ask, visible) => {
      if (!ask.isRun) return undefined;
      try {
        if (hidden === undefined)
          throw new HoldoutUnavailableError({ reason: HoldoutRefusal.RunFailed });
        const pins = await pinnedSuitesOf(context);
        const runs: HoldoutSuiteRun[] = pins.map((pin) => {
          const report = visible.find((one) => one.suite === pin.name);
          if (report === undefined)
            throw new HoldoutUnavailableError({ reason: HoldoutRefusal.RunFailed });
          return {
            suite: pin.name,
            holdoutReference: pin.holdoutReference,
            ...(pin.holdoutBudget === undefined ? {} : { holdoutBudget: pin.holdoutBudget }),
            ...(pin.holdoutMaxGap === undefined ? {} : { holdoutMaxGap: pin.holdoutMaxGap }),
            visible: passRateOf(report.summary),
            holdoutJudgeHash: judgeHashOf(report),
            evaluate: (cases) => hidden(context, pin.name, cases),
          };
        });
        const root = rootOf(context, applicationPathOf(context).file);
        const policy = readGatesPolicy(root) ?? {};
        const outcome = await holdoutStage(context, {
          root,
          trigger: ask.trigger,
          policy,
          suites: runs,
        });
        return outcome.failure;
      } catch (error) {
        if (error instanceof HoldoutUnavailableError) return unavailableOf(error);
        throw error;
      }
    },
  };
}

/** The hash of the judges a report ran: what the signed query records, so a change of the judges between runs is visible. */
function judgeHashOf(report: EvalRunReport): string {
  return (
    (report.judges ?? [])
      .map((one) => `${one.provider}/${one.model}`)
      .sort()
      .join(",") || "none"
  );
}
