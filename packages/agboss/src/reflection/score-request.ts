import type { Class } from "../components/injection.js";
import { checkedJudgeOf } from "../components/judge-parts.js";
import type { JudgeRecord } from "../components/judge-decorators.js";
import { ConfigError } from "../core/error-families/config-errors.js";
import { HistoryError } from "../core/error-families/history-errors.js";
import { shownValueOf } from "../core/shown-value.js";
import type { ExecutionHistoryRepository } from "../infrastructure/execution-history.repository.js";
import { days } from "../units/index.js";
import { admittedJudgeOf, type JudgeHome } from "./judge-certificate.js";
import { JudgeRefusal, ReflectionJudgeRefusedError } from "./live-judges.js";
import type { ReflectionScoreRequest, ScoringInstance } from "./scoring.js";

/** What of a `scoreSample` is decided before anything is read or spent (#1664): its limits, its window, its judges. */

const DEFAULT_RATE = 0.1;
const DEFAULT_WINDOW = days(7);

const refused = (what: string): never => {
  throw new ConfigError.Option({
    message: `reflection.scoreSample: ${what} — nothing was read or spent`,
  });
};

const isLimit = (value: unknown): boolean =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

/** A request without a limit is refused, as it would score until the end. */
function assertLimits({ maxSpendUsd, maxTokens }: ReflectionScoreRequest): void {
  if (maxSpendUsd === undefined && maxTokens === undefined)
    refused("give maxSpendUsd or maxTokens: a judge's model costs money");
  for (const [name, value] of Object.entries({ maxSpendUsd, maxTokens }))
    if (value !== undefined && !isLimit(value))
      refused(`${name} is ${shownValueOf(value)}, not a number above 0`);
}

/** The share of the runs, and the start of the window they are read from. */
export interface ScoringBounds {
  readonly sampleRate: number;
  readonly from: Date;
}

/** The limits, the rate and the start of the window, checked. */
export function boundsOf(request: ReflectionScoreRequest, now: Date): ScoringBounds {
  const { sampleRate = DEFAULT_RATE, sinceMs } = request;
  assertLimits(request);
  if (!isLimit(sampleRate) || sampleRate > 1)
    refused(`sampleRate is ${shownValueOf(sampleRate)}, not a number above 0 and up to 1`);
  const from = new Date(sinceMs ?? now.getTime() - DEFAULT_WINDOW);
  if (Number.isNaN(from.getTime()))
    refused(`sinceMs is ${shownValueOf(sinceMs)}, not an instant in milliseconds`);
  return { sampleRate, from };
}

/** The workflow's own parts: `undefined` when the application has none of that name. */
export function homeOf(
  { assembled, env, workflows }: ScoringInstance,
  workflow: string,
): JudgeHome | undefined {
  const deps = workflows.find((one) => one.config.name === workflow);
  return deps === undefined ? undefined : { assembled, workflow, env, deps };
}

/** A judge of the call: admitted, with the digest its claims carry. */
export interface SampleJudge {
  readonly judge: Class<object>;
  readonly meta: JudgeRecord;
  readonly judgeHash: string;
}

/** The judges the call names, or all of the workflow's; each held against its certificate, the first that fails refuses the call. */
export async function judgesOf(
  { assembled }: ScoringInstance,
  home: JudgeHome | undefined,
  request: ReflectionScoreRequest,
  now: Date,
): Promise<readonly SampleJudge[]> {
  const { workflow, judges: named } = request;
  const type = assembled.workflows.find((one) => one.config.name === workflow)?.graph.type;
  const declared = (assembled.reflection?.scoring?.judges ?? [])
    .filter((one) => one.workflow === type)
    .map((one) => ({ ...one, meta: checkedJudgeOf("live judge", one.judge).meta }));
  const unknown = (judge?: string) =>
    new ReflectionJudgeRefusedError({ workflow, judge, refusal: JudgeRefusal.NotDeclared });
  const chosen =
    named === undefined
      ? declared
      : [...new Set(named)].map((wanted) => {
          const found = declared.find(
            ({ judge, meta }) => judge === wanted || meta.name === wanted,
          );
          if (found === undefined) throw unknown(typeof wanted === "string" ? wanted : wanted.name);
          return found;
        });
  if (home === undefined || chosen.length === 0) throw unknown();
  const admitted: SampleJudge[] = [];
  for (const one of chosen) {
    const answer = await admittedJudgeOf(home, one, now);
    if ("refusal" in answer)
      throw new ReflectionJudgeRefusedError({
        workflow,
        judge: one.meta.name,
        ...answer,
      });
    admitted.push({ judge: one.judge, meta: one.meta, judgeHash: answer.judgeHash });
  }
  return admitted;
}

/** Where the workflow's kept runs are read. */
export interface KeptHistory {
  readonly history: ExecutionHistoryRepository;
  readonly keptMs: number;
}

/** The history the workflow keeps, and for how long; one that keeps none has nothing to score. */
export function historyOf({ assembled }: ScoringInstance, { deps }: JudgeHome): KeptHistory {
  const keptMs = assembled.executionRecordRetention;
  if (deps.executionHistory === undefined || keptMs === undefined)
    throw new HistoryError.NotConfigured({
      help: "keep the history: set @Application({ retention: { executionRecords } }) and a @Workflow({ historyTtl }) other than Ttl.None",
    });
  return { history: deps.executionHistory.repository, keptMs };
}
