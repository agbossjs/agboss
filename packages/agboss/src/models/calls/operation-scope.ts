import { AsyncLocalStorage } from "node:async_hooks";
import { currentFrame } from "../../flow/context/frame.js";
import { ComponentKind } from "../../flow/runtime/records.js";
import type { ModelOperation } from "../../metrics/model-metric-specs.js";

/**
 * What a model call is for, as `agboss.instance.models.*` labels it (#1612): a component that is not
 * the agent loop says it when it makes its call (`withOperation`, from the caller name of its charged
 * call); a call made without one is read off the step it runs in. Names the code owns, never a prompt.
 */

const operations = new AsyncLocalStorage<ModelOperation>();

/** The operation of a model call by the caller name its usage record carries (`judge:quality`, `reranker:docs`). */
const BY_PREFIX: readonly (readonly [string, ModelOperation])[] = [
  ["router:", "router"],
  ["judge:", "judge"],
  ["arbiter:", "arbiter"],
  ["compaction:", "compaction"],
  ["guardrail:", "guardrail"],
  ["reranker:", "reranker"],
  ["channel-interpreter:", "channel-interpreter"],
  ["pii:", "pii-policy"],
  ["embeddings:", "embeddings"],
  ["file-transcriber:", "file-transcriber"],
  ["files:transcriber", "file-transcriber"],
  ["file-redactor:", "file-redactor"],
  ["files:redactor", "file-redactor"],
];

/** The operation a caller name stands for; `undefined` for an agent's own name (the default). */
export function operationOfCaller(caller: string): ModelOperation | undefined {
  return BY_PREFIX.find(([prefix]) => caller.startsWith(prefix))?.[1];
}

/** `run` as the operation `operation`: the model calls it makes carry it. */
export const withOperation = <TResult>(
  operation: ModelOperation | undefined,
  run: () => TResult,
): TResult => (operation === undefined ? run() : operations.run(operation, run));

const BY_STEP: Readonly<Partial<Record<ComponentKind, ModelOperation>>> = {
  [ComponentKind.Router]: "router",
  [ComponentKind.Arbiter]: "arbiter",
  [ComponentKind.Judge]: "judge",
  [ComponentKind.Guardrail]: "guardrail",
  [ComponentKind.ChannelInterpreter]: "channel-interpreter",
  [ComponentKind.RagReranker]: "reranker",
};

/** The operation of the model call being made now: the scope's, else the step's, else an agent's. */
export function currentOperation(): ModelOperation {
  const scoped = operations.getStore();
  if (scoped !== undefined) return scoped;
  const frame = currentFrame();
  return (frame === undefined ? undefined : BY_STEP[frame.step.component.kind]) ?? "agent";
}
