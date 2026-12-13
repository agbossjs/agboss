import type { AgentsConfigOf } from "../config/types.js";
import type { LoopPolicySettings } from "../config/settings-types.js";
import type { AgentLoopPolicy } from "../flow/decorators/agent.js";
import { withoutUndefined } from "../types/defined.js";
import type { Class } from "./injection.js";
import { judgeNamesOf } from "./judge-parts.js";
import type { AgentMeta } from "./meta-types.js";
import { OMITTED_MODEL } from "../models/model-cascade.js";
import { modelProviderOf } from "../models/model-provider.decorator.js";
import { windowOfClass, type MemoryOverrides } from "../memory/memory.decorator.js";
import { ragSettings } from "./rag.js";

/** A loop policy as the config holds it (#1525): its ignored tools by name, as the agent's `tools` are. */
const loopPolicySettingsOf = (
  policy: AgentLoopPolicy,
  names: ReadonlyMap<Class, string>,
): LoopPolicySettings =>
  withoutUndefined({
    identicalCalls: policy.identicalCalls && withoutUndefined({ ...policy.identicalCalls }),
    consecutiveErrors:
      policy.consecutiveErrors && withoutUndefined({ ...policy.consecutiveErrors }),
    windowSize: policy.windowSize,
    ignoreTools: policy.ignoreTools?.map((cls) => names.get(cls) ?? cls.name),
  });

/** An agent's settings as the config holds them (tools by name). */
export function agentSettings(
  agent: AgentMeta,
  names: ReadonlyMap<Class, string>,
  memoryOverrides?: MemoryOverrides,
  defaultLoopPolicy?: AgentLoopPolicy,
): AgentsConfigOf<string>["agents"][string] {
  const loopPolicy = agent.loopPolicy ?? defaultLoopPolicy;
  const optional = {
    thinking: agent.thinking,
    temperature: agent.temperature,
    maxTokens: agent.maxTokens,
    cache: agent.cache,
    uncompactedTurns:
      agent.memory === undefined ? undefined : windowOfClass(agent.memory, memoryOverrides),
    maxModelCalls: agent.maxModelCalls,
    maxToolCalls: agent.maxToolCalls,
    maxRetries: agent.maxRetries,
    loopPolicy: loopPolicy === undefined ? undefined : loopPolicySettingsOf(loopPolicy, names),
  };
  const rag = ragSettings(agent);
  const judges = judgeNamesOf(agent);
  return {
    // no model named: the cascade resolves it to its provider's default (#1313)
    model: agent.model ?? OMITTED_MODEL,
    ...(agent.modelProvider === undefined
      ? {}
      : { modelProvider: modelProviderOf(agent.modelProvider).name }),
    description: agent.description,
    ...(judges.length === 0 ? {} : { judges }),
    tools: (agent.tools ?? []).map((cls) => names.get(cls) ?? cls.name),
    ...(rag.length === 0 ? {} : { rag }),
    ...Object.fromEntries(Object.entries(optional).filter(([, value]) => value !== undefined)),
  };
}
