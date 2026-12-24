import type { GraphDeps } from "../../../graph/deps.js";
import { bareRecordOf, ComponentKind } from "../records.js";
import type { RouteRequest, RouterEngine } from "../../../routers/index.js";
import type { RuntimeNode } from "../graph-model.js";
import { formatMemory, readerMemoryOf } from "../history.js";
import type { NodeRunner } from "../node-runner.js";
import { routerFailureOf } from "../router-error.js";
import type { LoadedRouter } from "../routers.js";
import { readInput } from "../scope.js";
import type { ExecutionStateType } from "../state.js";
import { visitNumberOf } from "../step-frame.js";
import { modelRouterLaunch } from "../launch/router-decision.js";
import { reportNodeEvent } from "../../observers/execution-event.js";
import type { BudgetMeter } from "../../../budgets/execution-budgets.js";
import { maskedModelText, type MaskedModelText } from "../../../pii/model-boundary.js";
import { boundaryInputOf } from "./boundary-input.js";
import { GuardrailSide } from "../../../components/policy-decorators.js";
import { type GuardrailsPassed, runGuardrails } from "../../../guardrails/runtime.js";
import { keepingSpend } from "../../../finops/report-to-frame.js";
import type { UsageRecord } from "../../../finops/usage.js";
import { totalCost } from "../../../finops/cost-report.js";
import type { PiiPolicySet } from "../../../pii/policy-set.js";
import type { PiiTokenMap } from "../../../pii/tokens.js";
import { RecursionDecider } from "../../analyse/recursion.js";
import { unreadyRoutesOf } from "../soft-stop.js";
import { definedOf } from "../../../infrastructure/clock.js";

/** What the router's model reads, masked — and of it the input message (what its guardrails check). */
interface MaskedRouterInput extends MaskedModelText {
  readonly input: string;
}

/** Texts through the router's PII policies, one after another: new tokens known to the next. */
async function maskedTexts(
  set: PiiPolicySet,
  texts: readonly string[],
  known: PiiTokenMap,
): Promise<{ readonly texts: readonly string[]; readonly masked: MaskedModelText }> {
  const tokens: Record<string, string> = {};
  const usage: UsageRecord[] = [];
  const masked: string[] = [];
  for (const text of texts) {
    const one = await keepingSpend(
      () => usage,
      () => maskedModelText(set, text, { ...known, ...tokens }),
    );
    Object.assign(tokens, one.tokens);
    usage.push(...one.usage);
    masked.push(one.text);
  }
  return { texts: masked, masked: { text: masked.join("\n\n"), tokens, usage } };
}

/**
 * What the router's model reads besides its static texts: the thread's memory, then its input
 * message (#270 Q51) — through its PII policies (#120: `sensitive` fields, the rules, the
 * execution's sensitive context values; a block rule refuses). With input guardrails the memory and
 * the input message are masked apart, so the guardrails read the input message as the model does.
 */
async function maskedInputOf(
  node: RuntimeNode,
  state: ExecutionStateType,
  deps: GraphDeps<string>,
  isGuarded: boolean,
): Promise<MaskedRouterInput> {
  const view = readerMemoryOf(state, node.id);
  const memory = formatMemory(view, {
    summaries: view.summaries.length,
    turns: view.history.length,
  });
  const boundary = boundaryInputOf(node, state, deps.pii);
  const parts = memory === "" ? [boundary.input] : [memory, boundary.input];
  if (deps.pii === undefined)
    return { text: parts.join("\n\n"), input: boundary.input, tokens: {}, usage: [] };
  const set = deps.pii
    .policiesOf(node.id)
    .withValues(boundary.pii.values)
    .withFieldKey(boundary.pii.key);
  const known = { ...state.piiTokens, ...boundary.pii.tokens };
  const { texts, masked } = await maskedTexts(set, isGuarded ? parts : [parts.join("\n\n")], known);
  const tokens = { ...boundary.pii.tokens, ...masked.tokens };
  // the input message is the last text masked: the only one, as a whole, of a router without guardrails
  // Stryker disable next-line StringLiteral: equivalent: the invariant's text only names it in the error nobody reaches
  const input = definedOf(texts[texts.length - 1], "a router masks its input message last");
  return { ...masked, input, tokens };
}

/**
 * The router's input guardrails (#120) on its masked input message: their spend and decisions. When one fails, what
 * the masking cost goes to the step.
 */
function guardedInput(
  node: RuntimeNode,
  masked: MaskedRouterInput,
  deps: GraphDeps<string>,
): Promise<GuardrailsPassed> {
  const guardrails = deps.guardrails?.inputOf(node.id) ?? [];
  if (guardrails.length === 0) return Promise.resolve({ usage: [], decisions: [] });
  const component = bareRecordOf(node.id, ComponentKind.Router);
  const checked = { text: masked.input, component, side: GuardrailSide.Input };
  return keepingSpend(
    () => masked.usage,
    () => runGuardrails(guardrails, checked, deps.observer),
  );
}

/** The router's request: its options and instructions over its masked input. */
const requestOf = (router: LoadedRouter, input: string): RouteRequest => ({
  input,
  options: router.routes.map((route) => ({ name: route.option, description: route.condition })),
  instructions: router.instructions,
});

/** The request as the model sees it: on the last level, without the recursive routes (#264). */
function shownRequest(
  node: RuntimeNode,
  request: RouteRequest,
  deps: GraphDeps<string>,
): RouteRequest {
  const hidden = unreadyRoutesOf(deps.graph, node.id, RecursionDecider.ModelRouter);
  const options = request.options.filter((option) => !hidden.includes(option.name));
  return { ...request, options };
}

/**
 * Spend counted at the call, like an agent's (#1090): in the ledger and marked before it reaches
 * the state, so no checkpoint write holds spend the ledger lacks, and an exhausted budget stops here:
 * its error carries all the step counted so far, not the last call's alone.
 */
export const counterOf = (
  budgets: BudgetMeter,
  spent: readonly UsageRecord[],
  path: readonly string[],
) => {
  const own: UsageRecord[] = [];
  return (records: readonly UsageRecord[]): readonly UsageRecord[] => {
    const kept = budgets.tally(records, path);
    own.push(...kept);
    budgets.check(spent, path, [...own]);
    return kept;
  };
};

/** A call's spend as a list: none when it reported none. */
const spendOf = (usage: UsageRecord | undefined): readonly UsageRecord[] =>
  usage === undefined ? [] : [usage];

/** Tells the observers a router's step ended: its route and what the step spent (#1613). */
const routerEnded =
  (deps: GraphDeps<string>, name: string) =>
  (output: { route: string; reason: string }, usage: readonly UsageRecord[]): Promise<void> =>
    reportNodeEvent((base) =>
      deps.observer?.onRouterEnd({ ...base, name, output, costUsd: totalCost(usage) }),
    );

/** The router's launch, decided after `before` was paid: when it fails, that goes to the step. */
const launchAfter = (
  before: readonly UsageRecord[],
  site: Parameters<typeof modelRouterLaunch>[0],
): ReturnType<typeof modelRouterLaunch> =>
  keepingSpend(
    () => before,
    () => modelRouterLaunch(site),
  );

/**
 * A model router (`DecidedBy.Model`, #272): its model decides on its `input` only — never the whole
 * path scope — through the decision gateway. A failed model call fails the step with
 * `StepError.Router` (its cause and spend kept); an answer that is not one of its routes, or not a
 * readable answer, with `StepError.RouterDecision` — never retried (#280 S19).
 */
export function routerRunner(
  node: RuntimeNode,
  router: LoadedRouter,
  engine: RouterEngine,
  deps: GraphDeps<string>,
  budgets: BudgetMeter,
): NodeRunner {
  return async (state, config) => {
    const name = node.id;
    const path = [...state.path, node.id];
    const counted = counterOf(budgets, state.usage, path);
    const isGuarded = (deps.guardrails?.inputOf(node.id) ?? []).length > 0;
    const maskedAt = await maskedInputOf(node, state, deps, isGuarded);
    const masked = { ...maskedAt, usage: counted(maskedAt.usage) };
    const { usage: guardedAt, decisions: guardrailDecisions } = await guardedInput(
      node,
      masked,
      deps,
    );
    const before = [...masked.usage, ...counted(guardedAt)];
    const request = requestOf(router, masked.text);
    const input = masked.text;
    const piiTokens = masked.tokens;
    await reportNodeEvent((base) => deps.observer?.onRouterStart({ ...base, name, input }));
    const ended = routerEnded(deps, name);
    const step = { nodeId: node.id, visitNumber: visitNumberOf(node, state) };
    const read = readInput(deps.graph, node, state).read;
    if (node.exits.launches.size > 0) {
      const decider = deps.launchDecisionFor?.(router);
      const site = { node, router, step, input, decider, ...{ config } };
      const launch = await launchAfter(before, site);
      const output = { route: launch.launch.join(", "), reason: launch.reason };
      const usage = [...before, ...counted(launch.usage)];
      await ended(output, usage);
      return { launch: launch.launch, read, usage, piiTokens, guardrailDecisions };
    }
    const outcome = await engine.route(shownRequest(node, request, deps));
    if (outcome.kind === "failed") {
      const failed = { ...outcome, usage: counted(spendOf(outcome.usage))[0] };
      throw routerFailureOf(step, failed, before);
    }
    const { next, reason } = outcome.decision;
    const output = { route: next, reason };
    const usage = [...before, ...counted(spendOf(outcome.usage))];
    await ended(output, usage);
    return { route: next, read, usage, piiTokens, guardrailDecisions };
  };
}
