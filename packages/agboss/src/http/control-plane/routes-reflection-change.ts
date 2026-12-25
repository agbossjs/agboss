import type { ServerResponse } from "node:http";
import type { ReflectionScoreReport } from "../../reflection/scoring.js";
import { usd, type Usd } from "../../units/index.js";
import { INSTANT_FORM, instantOf } from "./instant.js";
import {
  changeOf,
  given,
  invalidBody,
  numberField,
  positiveField,
  selectorField,
  textField,
} from "./mutation-input.js";
import type { ControlPlaneScoringLimits } from "./options.js";
import type { Change, ChangeResult, ChangeRoute, RouteContext } from "./route-types.js";

/** `POST /reflections/score-sample` (#1664): the one reflection route that calls models. It never runs without a limit in dollars. */

const SCORE_KEYS = [
  "workflow",
  "sampleRate",
  "maxSpendUsd",
  "maxTokens",
  "since",
  "idempotencyKey",
] as const;

/** The dollars a request may spend: its own or the host's default, never above the host's ceiling; refused when nobody named any. */
function spendOf(
  asked: number | undefined,
  { defaultSpendUsd, spendCeilingUsd }: ControlPlaneScoringLimits,
): Usd {
  const wanted = asked ?? defaultSpendUsd;
  if (wanted === undefined)
    throw invalidBody("maxSpendUsd limits what the judges may spend: name it, in USD");
  return usd(Math.min(wanted, spendCeilingUsd ?? wanted));
}

/** What a scoring says of itself in the audit: how many pairs of a run and a judge, and their cost. */
const scoredOf = (report: ReflectionScoreReport): ChangeResult => ({
  scored: report.passed + report.failed,
  spentUsd: report.spentUsd,
  spentTokens: report.spentTokens,
});

/** Aborts when the client is gone: nobody waits for the verdicts that are left. */
function leftOf(res: ServerResponse): AbortSignal {
  const left = new AbortController();
  const leave = (): void => {
    left.abort();
  };
  if (res.destroyed) leave();
  else res.once("close", leave);
  return left.signal;
}

/** Has the judges the application declares score kept runs, until the client leaves: a call under way is still settled. */
async function scoreSample(context: RouteContext): Promise<Change> {
  const { body, tenant } = await changeOf(context, SCORE_KEYS);
  const workflow = selectorField(body, "workflow");
  if (workflow === undefined) throw invalidBody("workflow names the workflow to score");
  const maxTokens = numberField(body, "maxTokens");
  if (maxTokens === 0) throw invalidBody("maxTokens is a whole number above 0");
  const maxSpendUsd = spendOf(positiveField(body, "maxSpendUsd"), context.scoringLimits);
  const since = textField(body, "since");
  const from = since === undefined ? undefined : instantOf(since);
  if (since !== undefined && from === undefined) throw invalidBody(`since is ${INSTANT_FORM}`);
  const request = {
    ...{ workflow, maxSpendUsd },
    ...given({
      sampleRate: positiveField(body, "sampleRate", 1),
      maxTokens,
      sinceMs: from?.getTime(),
      idempotencyKey: selectorField(body, "idempotencyKey"),
    }),
  };
  let report: ReflectionScoreReport | undefined;
  return {
    ...tenant,
    target: { workflow },
    result: () => (report === undefined ? {} : scoredOf(report)),
    run: async () => {
      // one that names no tenant is refused by the service, as every read of it is
      const asked = { ...request, ...tenant } as typeof request & { readonly tenantId: string };
      const signal = leftOf(context.res);
      report = await context.app.reflection.scoreSample({ ...asked, signal });
      return report;
    },
  };
}

export const REFLECTION_CHANGE_ROUTES: readonly ChangeRoute[] = [
  {
    method: "POST",
    path: "/reflections/score-sample",
    capability: "operate",
    action: "reflections.score-sample",
    plan: scoreSample,
  },
];
