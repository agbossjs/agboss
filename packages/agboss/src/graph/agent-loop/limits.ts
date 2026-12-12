import { LimitError } from "../../core/error-families/limit-errors.js";
import { usd } from "../../units/index.js";
import { totalCost, type UsageRecord } from "../../finops/usage.js";
import { countBoundOf, shownLimit } from "../count-limit.js";
import { violation, type RuleViolation } from "../rule-error.js";
import type { AgentsConfigOf } from "../../config/types.js";
import type { LoopPolicySettings, SpinThresholdSettings } from "../../config/settings-types.js";
import { loopUsage, type AgentLoopStateType } from "./state.js";

/**
 * What one call of an agent may do, counted from the flow handing it work to its replyWith: model calls
 * and tool calls. (`judgeSendBacks` joins them with the judges, #123.)
 */
export interface AgentLoopLimits {
  readonly modelCalls: number;
  readonly toolCalls: number;
}

/** The name of one agent limit, as its boundary key ends: `agents.<name>.limits.<limit>`. */
export type AgentLimit = keyof AgentLoopLimits;

export const DEFAULT_AGENT_LIMITS: AgentLoopLimits = { modelCalls: 12, toolCalls: 20 };

/** An agent's limits and which of them are the framework's defaults (shown as `(default)`). */
export interface ResolvedAgentLimits {
  readonly limits: AgentLoopLimits;
  readonly defaulted: readonly AgentLimit[];
}

/** The caps an agent sets (`@Agent({ executionLimits })`), as its settings hold them. */
export interface AgentLimitSettings {
  readonly maxModelCalls?: number | undefined;
  readonly maxToolCalls?: number | undefined;
}

/**
 * `modelCalls` comes from the agent's `executionLimits.maxModelCalls`, `toolCalls` from its `maxToolCalls` — else
 * `defaults.tools.maxToolCalls` — when set; each other is the default.
 */
export function resolveAgentLimits(
  agent: AgentLimitSettings | undefined,
  defaultMaxToolCalls: number | undefined,
): ResolvedAgentLimits {
  // a value that is no count (untyped code, parsed JSON) is a bound of 0: assembly refuses it
  // (`[limits.count-invalid]`, #1373), and a call that got past still stops at the first call
  const bound = (value: number | undefined): number | undefined =>
    value === undefined ? undefined : countBoundOf(value);
  const modelCalls = bound(agent?.maxModelCalls);
  const toolCalls = bound(
    [agent?.maxToolCalls, defaultMaxToolCalls].find((value) => value !== undefined),
  );
  return {
    limits: {
      modelCalls: modelCalls ?? DEFAULT_AGENT_LIMITS.modelCalls,
      toolCalls: toolCalls ?? DEFAULT_AGENT_LIMITS.toolCalls,
    },
    defaulted: [
      ...(modelCalls === undefined ? (["modelCalls"] as const) : []),
      ...(toolCalls === undefined ? (["toolCalls"] as const) : []),
    ],
  };
}

/** What crossed an agent limit: the agent, the limit, the count it would reach, spend not in state yet. */
export interface AgentLimitBreach {
  readonly agent: string;
  readonly limit: AgentLimit;
  readonly max: number;
  readonly actual: number;
  readonly spent: readonly UsageRecord[];
}

/** Fails the run at an agent limit; the loop's spend so far travels with the error to the ledger. */
export function agentLimitError(
  state: AgentLoopStateType,
  breach: AgentLimitBreach,
): LimitError.Agent {
  const usage = [...loopUsage(state), ...breach.spent];
  return new LimitError.Agent({
    key: `agents.${breach.agent}.limits.${breach.limit}`,
    limit: breach.max,
    actual: breach.actual,
    path: state.flowPath,
    spentUsd: usd(totalCost(state.usage) + totalCost(breach.spent)),
    usage,
  });
}

/**
 * An agent's spin protection as its loop reads it (#1525): the declared thresholds, the window of
 * `identicalCalls` resolved (the visit's latest `windowSize` calls, else `maxToolCalls` of them — the
 * whole visit) and the tools never counted, by name. An agent with none is never guarded.
 */
export interface ResolvedLoopPolicy {
  readonly identicalCalls?: SpinThresholdSettings;
  readonly consecutiveErrors?: SpinThresholdSettings;
  readonly windowSize: number;
  readonly ignoreTools: readonly string[];
}

/** The policy the loop reads, from the agent's settings and its tool-call limit; none when nothing is guarded. */
export function resolveLoopPolicy(
  settings: LoopPolicySettings | undefined,
  toolCalls: number,
): ResolvedLoopPolicy | undefined {
  if (settings === undefined) return undefined;
  const { identicalCalls, consecutiveErrors } = settings;
  if (identicalCalls === undefined && consecutiveErrors === undefined) return undefined;
  return {
    ...(identicalCalls === undefined ? {} : { identicalCalls }),
    ...(consecutiveErrors === undefined ? {} : { consecutiveErrors }),
    windowSize: settings.windowSize ?? toolCalls,
    ignoreTools: settings.ignoreTools ?? [],
  };
}

/** Whether `value` is a whole number from `least`. */
const isWholeFrom = (value: unknown, least: number): boolean =>
  Number.isInteger(value) && (value as number) >= least;

/** What is wrong with one threshold of a policy: its counts, their order, and `failAt` against `maxToolCalls`. */
function thresholdProblems(
  field: string,
  threshold: SpinThresholdSettings,
  maxToolCalls: number,
): string[] {
  const { remindAt, failAt } = threshold;
  const problems: string[] = [];
  if (!isWholeFrom(failAt, 2))
    problems.push(`${field}.failAt is ${shownLimit(failAt)}, not a whole number from 2`);
  else if (failAt > maxToolCalls)
    problems.push(
      `${field}.failAt is ${String(failAt)}, above maxToolCalls ${String(maxToolCalls)}: the tool-call limit fails first`,
    );
  if (remindAt === undefined) return problems;
  if (!isWholeFrom(remindAt, 2))
    problems.push(`${field}.remindAt is ${shownLimit(remindAt)}, not a whole number from 2`);
  else if (isWholeFrom(failAt, 2) && remindAt >= failAt)
    problems.push(
      `${field}.remindAt is ${String(remindAt)}, not below failAt ${String(failAt)}: the reminder would never be read`,
    );
  return problems;
}

/**
 * `[limits.loop-policy-invalid]` (#1525): each declared threshold counts from 2 with `remindAt` below
 * `failAt` and `failAt` at most the agent's `maxToolCalls`; `windowSize` is a whole number from 1; every
 * ignored tool is one of the agent's; and a policy guards something. Each problem names the setting and
 * its number, never a text.
 */
export function loopPolicyProblems(
  settings: LoopPolicySettings,
  maxToolCalls: number,
  tools: readonly string[],
): string[] {
  const { identicalCalls, consecutiveErrors, windowSize } = settings;
  const guarded = identicalCalls !== undefined || consecutiveErrors !== undefined;
  return [
    ...(guarded
      ? []
      : ["it declares neither identicalCalls nor consecutiveErrors: it guards nothing"]),
    ...(identicalCalls === undefined
      ? []
      : thresholdProblems("identicalCalls", identicalCalls, maxToolCalls)),
    ...(consecutiveErrors === undefined
      ? []
      : thresholdProblems("consecutiveErrors", consecutiveErrors, maxToolCalls)),
    ...(windowSize === undefined || isWholeFrom(windowSize, 1)
      ? []
      : [`windowSize is ${shownLimit(windowSize)}, not a whole number from 1`]),
    ...(settings.ignoreTools ?? [])
      .filter((tool) => !tools.includes(tool))
      .map((tool) => `ignoreTools names ${tool}, which is not one of the agent's tools`),
  ];
}

/** The violations of every agent's loop policy in a workflow's config (#1525). */
export function loopPolicyViolations(config: AgentsConfigOf<string>): RuleViolation[] {
  return Object.entries(config.agents).flatMap(([name, agent]) => {
    if (agent.loopPolicy === undefined) return [];
    const { limits } = resolveAgentLimits(agent, config.defaults.tools?.maxToolCalls);
    return loopPolicyProblems(agent.loopPolicy, limits.toolCalls, agent.tools ?? []).map(
      (problem) =>
        violation(
          "limits.loop-policy-invalid",
          `${name}: executionLimits.loopPolicy — ${problem}`,
          [name],
        ),
    );
  });
}
