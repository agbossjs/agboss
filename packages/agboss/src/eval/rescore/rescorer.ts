import type { BuiltApplication } from "../../application/create-app.js";
import { requireApplication } from "../../application/application.js";
import { startsOfApplication } from "../../application/application-starts.js";
import { causeOptionOf, type PlainErrorOptions } from "../../core/errors.js";
import type { Class } from "../../components/injection.js";
import { checkedJudgeOf } from "../../components/judge-parts.js";
import { criterionLoaderOf } from "../judge-gate/judge-world.js";
import { judgeThroughReplay } from "../replay/judge-replay.js";
import type { EvalReplay } from "../replay/session.js";
import { caseContextValuesOf } from "../run/case-frame.js";
import { runJudgeCheck, type JudgedTurn } from "../run/judge-check.js";
import type { SpendMeter } from "../run/spend-meter.js";
import { checkEvalSuite } from "../suite/check-suite.js";
import { runTokensOfChecks } from "./rescore-spend.js";
import type { JudgeRescorer } from "./rescore-report.js";

/**
 * Where the new verdicts of a rescore come from (#871): the replay cache first — a verdict recorded for this very judge (its
 * manifest), this case and run and what it was shown is a `$0` hit — and, only when the caller allowed it (`fillMissing`),
 * the judge's own model on what it was shown, metered against the run's limits. Without either, a verdict is missing. No agent
 * ever runs.
 */

/** What a rescore may reach besides the cache: the built application, and the meter its live calls are charged to. */
export interface RescoreLive {
  readonly built: BuiltApplication;
  readonly meter: SpendMeter;
}

/** The meter's limit was reached before a live verdict: the rescore stops, nothing is saved. */
export class RescoreBudgetExceeded extends Error {
  static readonly code = "eval.rescore-budget-exceeded" as const;
  readonly code = RescoreBudgetExceeded.code;
  override name = "RescoreBudgetExceeded";

  constructor(options: PlainErrorOptions) {
    super(options.message, causeOptionOf(options.cause));
  }
}

/** A verdict that is not in the cache, where no judge may be run. */
class NoVerdictHere extends Error {
  override name = "NoVerdictHere";
}

/** The rescorer of one suite's report: the cache when there is a session, the judges' models when `live` is given. */
export function rescorerOf(
  suite: Class,
  how: {
    readonly application: Class;
    readonly suiteName: string;
    readonly replay?: EvalReplay | undefined;
    readonly live?: RescoreLive | undefined;
  },
): JudgeRescorer {
  const meta = checkEvalSuite(how.application, suite);
  const classes = new Map<string, Class<object>>();
  for (const judge of [...meta.judges, ...meta.cases.flatMap((one) => one.judges ?? [])])
    classes.set(checkedJudgeOf("eval rescore", judge).meta.name, judge);
  return async (target, artifacts) => {
    const judge = classes.get(target.judge);
    if (judge === undefined) return undefined;
    const live = async () => {
      if (how.live === undefined) throw new NoVerdictHere(target.judge);
      return liveVerdictOf(how.live, meta, judge, target, artifacts);
    };
    try {
      if (how.replay === undefined) return await live();
      return await judgeThroughReplay(
        {
          replay: how.replay,
          suite: how.suiteName,
          caseName: target.caseName,
          run: target.run,
        },
        target.judge,
        artifacts,
        live,
      );
    } catch (error) {
      if (error instanceof NoVerdictHere) return undefined;
      throw error;
    }
  };
}

async function liveVerdictOf(
  live: RescoreLive,
  meta: ReturnType<typeof checkEvalSuite>,
  judge: Class<object>,
  target: Parameters<JudgeRescorer>[0],
  artifacts: Parameters<JudgeRescorer>[1],
) {
  const { built } = live;
  if (live.meter.isExceeded())
    throw new RescoreBudgetExceeded({ message: "the limit of the rescore was reached" });
  const { application } = built.assembled;
  const start = startsOfApplication(application).find((found) => found.component === meta.start);
  const workflow = built.workflows.find((found) => found.deps.config.name === start?.workflow);
  if (workflow === undefined) throw new Error(`${meta.name}: its start is not built`);
  const written = meta.cases.find((one) => one.name === target.caseName);
  if (written === undefined) throw new NoVerdictHere(target.caseName);
  const provider =
    meta.modelProvider ?? requireApplication(application, "eval rescore").options.modelProvider;
  const turn: JudgedTurn = {
    ...artifacts,
    executionId: `rescore-${target.caseName}-${String(target.run)}`,
    threadId: `rescore-${target.caseName}-${String(target.run)}`,
    values: caseContextValuesOf(workflow.deps, written),
    toolCallsByTurn: [{ turn: 0, calls: artifacts.toolCalls }],
  };
  const result = await runJudgeCheck(
    workflow.deps,
    judge,
    turn,
    provider,
    criterionLoaderOf(built.assembled, workflow.deps.config.name, process.env)(),
  );
  live.meter.charge({ usd: result.spentUsd ?? 0, tokens: runTokensOfChecks([result]) });
  return result;
}
