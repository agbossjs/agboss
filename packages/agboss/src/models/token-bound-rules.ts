import type { AgentsConfigOf } from "../config/types.js";
import { ConfigError } from "../core/error-families/config-errors.js";
import { shownLimit } from "../graph/count-limit.js";
import { violation, type RuleViolation } from "../graph/rule-error.js";
import type { ModelUse } from "./uses.js";
import { modelProviderOf, type ModelProviderType } from "./model-provider.decorator.js";
import { ModelKind } from "./model-kind.js";

/**
 * The bounds of what one model call may produce (#1462, decision 83): its output ceiling `maxTokens`
 * comes through the cascade — the component's own where it has one, `@Workflow({ defaults: { models:
 * { maxTokens } } })`, `@Application({ defaults: { models: { maxTokens } } })` — with no built-in value
 * (`[limits.max-tokens-required]`, a whole number from 1 or `[limits.max-tokens-invalid]`), and its
 * thinking is bounded too: `Reasoning.off()` or `Reasoning.on({ budget })` with a whole budget from 1
 * (`[limits.reasoning-unbounded]`). A decisions model answers in a few tokens and has no `maxTokens`.
 */

const isLimit = (value: unknown): boolean =>
  typeof value === "number" && Number.isInteger(value) && value > 0;

/** `Reasoning.modelDecides()` is gone: a value that leaves the thinking to the model, or has no whole budget, is unbounded. */
function reasoningProblemOf(reasoning: unknown): string | undefined {
  if (typeof reasoning !== "object" || reasoning === null) return undefined;
  const value = reasoning as {
    readonly kind?: unknown;
    readonly budget?: { readonly tokens?: unknown };
    readonly effort?: unknown;
  };
  if (value.kind === "model-decides") return "leaves the thinking to the model";
  // an effort alone is a bound: `maxTokens` holds completion and thinking together
  if (value.kind === "on" && value.budget === undefined && typeof value.effort === "string")
    return undefined;
  if (value.kind === "on" && !isLimit(value.budget?.tokens))
    return "turns thinking on with no whole budget or effort";
  return undefined;
}

const unboundedMessage = (where: string, problem: string): string =>
  `${where}: its reasoning ${problem} — Reasoning.off() or Reasoning.on({ budget: { tokens: 2048 } }) or Reasoning.on({ effort }): thinking is paid in tokens and has a bound`;

/** Every place a config sets a `maxTokens` or a reasoning: the defaults, an agent, a memory, a judge, an agent's files. */
function boundSettingsOf(
  config: AgentsConfigOf<string>,
): readonly { where: string; maxTokens: unknown; thinking: unknown }[] {
  return [
    {
      where: "defaults.models",
      maxTokens: config.defaults.models.maxTokens,
      thinking: config.defaults.models.thinking,
    },
    ...Object.entries(config.agents).map(([agent, own]) => ({
      where: `agents.${agent}`,
      maxTokens: own.maxTokens,
      thinking: own.thinking,
    })),
    ...Object.entries(config.memories ?? {}).flatMap(([memory, own]) =>
      own.model === undefined
        ? []
        : [
            {
              where: `memories.${memory}`,
              maxTokens: own.model.maxTokens,
              thinking: own.model.thinking,
            },
          ],
    ),
    ...Object.entries(config.judges ?? {}).map(([judge, own]) => ({
      where: `judges.${judge}`,
      maxTokens: own.maxTokens,
      thinking: own.thinking,
    })),
    ...Object.entries(config.agents).flatMap(([agent, own]) =>
      own.files === undefined
        ? []
        : [
            {
              where: `agents.${agent}.files`,
              maxTokens: own.files.transcriptionMaxTokens,
              thinking: undefined,
            },
          ],
    ),
  ];
}

/**
 * What is wrong in the config before anything reads it: an own or default `maxTokens` that is no whole
 * number from 1 (`[limits.max-tokens-invalid]`), a reasoning with no bound (`[limits.reasoning-unbounded]`).
 * Each names the setting and the value's kind, never a model's text.
 */
export function configBoundViolations(config: AgentsConfigOf<string>): readonly RuleViolation[] {
  const name = config.name;
  const settings = boundSettingsOf(config);
  return settings.flatMap(({ where, maxTokens, thinking }) => [
    ...(maxTokens === undefined || isLimit(maxTokens)
      ? []
      : [
          violation(
            "limits.max-tokens-invalid",
            `${name} ${where}: maxTokens is ${shownLimit(maxTokens)}, not a whole number of tokens from 1`,
            [name],
          ),
        ]),
    ...unboundedReasoning(name, where, thinking),
  ]);
}

function unboundedReasoning(name: string, where: string, thinking: unknown): RuleViolation[] {
  const problem = reasoningProblemOf(thinking);
  return problem === undefined
    ? []
    : [
        violation("limits.reasoning-unbounded", `${name} ${unboundedMessage(where, problem)}`, [
          name,
        ]),
      ];
}

/**
 * `[limits.max-tokens-required]` for every chat model use whose cascade gives no output ceiling: an
 * agent, a model router, arbiter or guardrail, a judge, a reranker, a reply interpreter, a PII policy's
 * model, a compaction's, the built-in transcriber's and redactor's (`ModelFileTranscriber`,
 * `ModelImageRedactor`).
 */
export function maxTokensRequiredViolations(
  config: AgentsConfigOf<string>,
  uses: readonly ModelUse[],
): readonly RuleViolation[] {
  const inherited = config.defaults.models.maxTokens;
  return uses.flatMap((use) => {
    if (use.purpose !== ModelKind.Chat) return [];
    const own = use.settings === undefined ? inherited : use.settings.maxTokens;
    if (own !== undefined) return [];
    const message =
      `${config.name} ${use.key} = ${use.model}: no maxTokens — the output ceiling of a model call ` +
      "comes from the component, else @Workflow({ defaults: { models: { maxTokens: 4096 } } }), else " +
      "@Application({ defaults: { models: { maxTokens: 4096 } } }), with no built-in value";
    return [violation("limits.max-tokens-required", message, [config.name])];
  });
}

/** `[limits.reasoning-unbounded]` for a `@ModelProvider` whose own `reasoning` is unbounded. */
export function providerReasoningViolations(
  providers: readonly ModelProviderType[],
): readonly RuleViolation[] {
  return providers.flatMap((cls) => {
    const { name, reasoning } = modelProviderOf(cls);
    const problem = reasoningProblemOf(reasoning);
    return problem === undefined
      ? []
      : [
          violation(
            "limits.reasoning-unbounded",
            unboundedMessage(`model provider ${name}`, problem),
            [name],
          ),
        ];
  });
}

/** The last line of defence of a call whose cascade gave no `maxTokens`: assembly reports it first (`[limits.max-tokens-required]`). */
export const maxTokensMissing = (model: string): ConfigError.GraphRules =>
  new ConfigError.GraphRules({
    violations: [
      violation(
        "limits.max-tokens-required",
        `${model}: no maxTokens — set defaults.models.maxTokens on the workflow or the application`,
        [],
      ),
    ],
  });
