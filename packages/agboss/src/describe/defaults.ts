import { sentTemperatureOf } from "../models/sampling.js";
import { reasoningOfThinking } from "../models/reasoning.js";
import {
  defaultSourceOf,
  defaultsLevelsOf,
  uncompactedTurnsSourceOf,
  type DefaultSource,
} from "../config/defaults.js";
import { CUSTOM_COMPACTION, CompactionStrategy } from "../memory/memory.decorator.js";
import { memoryPlanOf, type CompactionInUse } from "../memory/plan.js";
import type { LoadedRouter } from "../flow/runtime/routers.js";
import type { AssembledWorkflow } from "../workflow.js";
import { defaultMaxResultSizeOf, type AnyTool } from "../tools/index.js";

/**
 * Where `agboss describe`'s values came from (#261 AC12): a component's own field, the `defaults`
 * of its workflow or application, or the framework's built-in.
 */

type AgentSettings = AssembledWorkflow["config"]["agents"][string];

/** `(own)`, `(ask-workflow)` / `(ask-application)`, or `(built-in)`. */
const sourceLabel = (own: boolean, source: DefaultSource | undefined): string =>
  own ? "(own)" : source === undefined ? "(built-in)" : `(${source.name})`;

function sourceOf(
  bundle: AssembledWorkflow,
  section: "models" | "router" | "tools",
  field: string,
): DefaultSource | undefined {
  const levels = defaultsLevelsOf(bundle.graph);
  return levels === undefined ? undefined : defaultSourceOf(levels, section, field);
}

/** A router's model and where it came from: its own, or `defaults.router.model` of a level. */
export function routerModelSource(bundle: AssembledWorkflow, router: LoadedRouter): string {
  const node = bundle.graph.nodes.get(router.name);
  const options: unknown = node?.declaration.options;
  const own = typeof options === "object" && options !== null && "model" in options;
  if (own) return "(own)";
  const source = sourceOf(bundle, "router", "model");
  return source === undefined
    ? "(defaults.router.model)"
    : `(defaults.router.model of ${source.name})`;
}

/** Where the window came from: a workflow's or application's `uncompactedTurns`, else the built-in. */
function windowSourceOf(bundle: AssembledWorkflow): DefaultSource | undefined {
  const levels = defaultsLevelsOf(bundle.graph);
  return levels === undefined ? undefined : uncompactedTurnsSourceOf(levels);
}

/** A size as `agboss describe` prints it: `64 KB`, or `1000 bytes` when it is not whole kilobytes. */
const sizeLabel = (bytes: number): string =>
  bytes % 1024 === 0 ? `${String(bytes / 1024)} KB` : `${String(bytes)} bytes`;

/**
 * What a model reads of one result of a tool at most and where it came from (#336): the tool's own
 * `maxResultSize`, else `defaults.tools.maxResultSize` of its workflow or application, else the
 * built-in — `maxResultSize 64 KB (desk-application)`.
 */
export function maxResultSizeLabel(bundle: AssembledWorkflow, tool: AnyTool): string {
  const size =
    tool.maxResultSize ?? defaultMaxResultSizeOf(bundle.config.defaults.tools?.maxResultSize);
  const source = sourceLabel(
    tool.maxResultSize !== undefined,
    sourceOf(bundle, "tools", "maxResultSize"),
  );
  return `maxResultSize ${sizeLabel(size)} ${source}`;
}

/**
 * `defaults: temperature 0 (ask-application) · maxTokens 512 (own) · uncompactedTurns 5 (ask-workflow)`. The temperature is
 * the one the agent's provider sends, as the manifest records it: `unset` where none is set and none is sent (Azure).
 */
export function agentDefaultsLine(bundle: AssembledWorkflow, agent: AgentSettings): string {
  const { defaults } = bundle.config;
  const thinking = agent.thinking ?? defaults.models.thinking;
  const temperature = sentTemperatureOf(
    {
      temperature: agent.temperature ?? defaults.models.temperature,
      modelProvider: agent.modelProvider,
      ...(thinking === undefined ? {} : { reasoning: reasoningOfThinking(thinking) }),
    },
    bundle.modelProviders,
  );
  const maxTokens = agent.maxTokens ?? defaults.models.maxTokens;
  const window = agent.uncompactedTurns ?? defaults.uncompactedTurns;
  const parts = [
    `temperature ${temperature === undefined ? "unset" : String(temperature)} ${sourceLabel(agent.temperature !== undefined, sourceOf(bundle, "models", "temperature"))}`,
    `maxTokens ${maxTokens === undefined ? "unset" : String(maxTokens)} ${sourceLabel(agent.maxTokens !== undefined, sourceOf(bundle, "models", "maxTokens"))}`,
    `uncompactedTurns ${String(window)} ${sourceLabel(agent.uncompactedTurns !== undefined, windowSourceOf(bundle))}`,
  ];
  return `    defaults: ${parts.join(" · ")}`;
}

/** The `compaction` an element's own decorator sets; undefined when it sets none. */
function ownCompactionOf(bundle: AssembledWorkflow, element: string): unknown {
  const options: unknown = bundle.graph.nodes.get(element)?.declaration.options;
  return typeof options === "object" && options !== null && "memory" in options
    ? options.memory
    : undefined;
}

/**
 * Where an agent's compaction came from (#120 PR 3, #268): its own `compaction`, else its
 * workflow's, else its application's — the single setting's levels, the lowest that sets it wins.
 */
export function compactionSourceOf(bundle: AssembledWorkflow, element: string): string {
  if (ownCompactionOf(bundle, element) !== undefined) return "(own)";
  return `(${bundle.config.name})`;
}

/** `agboss describe`'s memory section (#120 PR 3): each compaction in use, or the window only. */

/** One compaction in use (#120 PR 3): its strategy, settings, model and window. */
function compactionLine(compaction: CompactionInUse, model: string | undefined): string {
  const every = `every ${String(compaction.turnsBetweenCompactions)} turns`;
  const window = `older than ${String(compaction.window)} turns`;
  // a custom one (#382): its class compacts — no model, no limits of a summary
  if (compaction.strategy === CUSTOM_COMPACTION)
    return `  ${compaction.name} — strategy: custom (${compaction.type.name}.compact()) ${every} · ${window}`;
  const queue =
    compaction.strategy === CompactionStrategy.SummaryQueue
      ? `, queue ${String(compaction.summaryQueueLength)}`
      : "";
  return `  ${compaction.name} — ${compaction.strategy} ${every}${queue} · summaryMaxTokens ${String(compaction.summaryMaxTokens)} · ${model ?? "?"} · ${window}`;
}

/** The compactions that write summaries, or "window only". */
export function memoryLines(bundle: AssembledWorkflow): string[] {
  const plan = memoryPlanOf(bundle.config, bundle.memories);
  if (plan.compactions.length === 0) return ["memory    window only (no summaries)"];
  return [
    "memory",
    ...plan.compactions.map((compaction) =>
      compactionLine(compaction, bundle.config.memories?.[compaction.name]?.model?.model),
    ),
  ];
}
