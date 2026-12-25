/**
 * Stores the whole checkpoint write of a task that finished after its pass's signal aborted (#1852).
 *
 * LangGraph's runner drops a task's commit once its abort signal fires, even when the step body
 * ran to completion and returned a valid update. This helper runs the compiled node's own writers
 * over that update with a fresh live signal — keeping the task's local `__pregel_send` fed so
 * conditional-edge writers see the updated channels — and writes every captured pending write via
 * `saver.putWrites` at the task's parent checkpoint namespace and id.
 *
 * Because this touches LangGraph internals (`nodes[name].getWriters()` / `.writers`,
 * `__pregel_send`, `__pregel_task_id`, `checkpoint_ns`, `checkpoint_map`), it lives in the
 * adapter and fails loudly with {@link IncompatibleLangGraphError} when a LangGraph version
 * changes any of those contracts.
 */
import { tenantAndRootOf } from "../infrastructure/checkpoint-threads.js";
import type { BaseCheckpointSaver, PendingWrite } from "./checkpoints.js";
import type { RunnableConfig } from "./runnables.js";

/** Raised when the installed LangGraph does not expose the internal hooks `storeLateWrites` needs. */
export class IncompatibleLangGraphError extends Error {
  override name = "IncompatibleLangGraphError";
}

/** Inputs needed to persist a late task's writes into the checkpoint saver. */
export interface LateWriteTarget {
  readonly graph: unknown;
  readonly saver: BaseCheckpointSaver;
  readonly nodeName: string;
  readonly update: unknown;
  readonly config: RunnableConfig;
}

interface WriterLike {
  invoke(input: unknown, config?: RunnableConfig): Promise<unknown>;
}

type PregelSend = (writes: readonly PendingWrite[]) => unknown;

interface LateConfigurable extends Record<string, unknown> {
  readonly thread_id: string;
  readonly checkpoint_ns: string;
  readonly checkpoint_id?: string | undefined;
  readonly checkpoint_map?: Readonly<Record<string, unknown>> | undefined;
  readonly __pregel_send: PregelSend;
  readonly __pregel_task_id: string;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null;

const isWriterLike = (value: unknown): value is WriterLike =>
  isRecord(value) && typeof value.invoke === "function";

const isPendingWrite = (value: unknown): value is PendingWrite =>
  Array.isArray(value) && value.length === 2 && typeof value[0] === "string";

function incompatible(detail: string): never {
  throw new IncompatibleLangGraphError(
    `Incompatible LangGraph runtime for late write persistence: ${detail}`,
  );
}

function configurableOf(config: RunnableConfig): LateConfigurable {
  const configurable = config.configurable;
  if (!isRecord(configurable)) incompatible("config.configurable is missing");
  if (typeof configurable.__pregel_send !== "function")
    incompatible("config.configurable.__pregel_send is not a function");
  if (typeof configurable.__pregel_task_id !== "string" || configurable.__pregel_task_id === "")
    incompatible("config.configurable.__pregel_task_id is missing");
  if (typeof configurable.thread_id !== "string")
    incompatible("config.configurable.thread_id is missing");
  if (typeof configurable.checkpoint_ns !== "string")
    incompatible("config.configurable.checkpoint_ns is missing");
  return configurable as LateConfigurable;
}

function checkpointIdOf(configurable: LateConfigurable, parentNamespace: string): string {
  const map = isRecord(configurable.checkpoint_map) ? configurable.checkpoint_map : undefined;
  const mapped = map?.[parentNamespace];
  const candidate = mapped ?? configurable.checkpoint_id;
  if (typeof candidate !== "string" || candidate === "")
    incompatible(`no checkpoint_id found for namespace "${parentNamespace}"`);
  return candidate;
}

function writersOf(graph: unknown, nodeName: string): readonly WriterLike[] {
  if (!isRecord(graph) || !isRecord(graph.nodes))
    incompatible("compiled graph does not expose a nodes map");
  const node = graph.nodes[nodeName];
  if (!isRecord(node)) incompatible(`compiled graph has no node "${nodeName}"`);
  const raw: unknown =
    typeof node.getWriters === "function"
      ? (node.getWriters as () => unknown).call(node)
      : node.writers;
  if (!Array.isArray(raw))
    incompatible(`node "${nodeName}" exposes neither getWriters() nor writers`);
  const writers: WriterLike[] = [];
  for (const writer of raw) {
    if (!isWriterLike(writer))
      incompatible(`node "${nodeName}" has a writer without an invoke() method`);
    writers.push(writer);
  }
  return writers;
}

/**
 * Runs `nodeName`'s own writers over `update` with a live signal and persists all emitted writes
 * to `saver.putWrites`. Returns the written channel names in emission order.
 */
export async function storeLateWrites(target: LateWriteTarget): Promise<readonly string[]> {
  const configurable = configurableOf(target.config);
  const writers = writersOf(target.graph, target.nodeName);
  const parentNs = configurable.checkpoint_ns.split("|").slice(0, -1).join("|");
  const checkpointId = checkpointIdOf(configurable, parentNs);
  const send = configurable.__pregel_send;
  const kept: PendingWrite[] = [];
  const liveConfig: RunnableConfig = {
    ...target.config,
    signal: new AbortController().signal,
    configurable: {
      ...configurable,
      // Needed by LangGraph conditional-edge writers (proven by late-writes.test.ts: without forwarding
      // to `send`, `branch:to:*` is never emitted on the single-step late write path, L1/#1852).
      __pregel_send: (writes: readonly unknown[]) => {
        for (const entry of writes) {
          if (!isPendingWrite(entry))
            incompatible(`__pregel_send received a non-tuple write for node "${target.nodeName}"`);
          kept.push(entry);
        }
        send(writes as readonly PendingWrite[]);
      },
    },
  };
  for (const writer of writers) await writer.invoke(target.update, liveConfig);
  const at: RunnableConfig = {
    configurable: {
      thread_id: configurable.thread_id,
      checkpoint_ns: parentNs,
      checkpoint_id: checkpointId,
      // H2 (#1852): preserve tenant_id and root_execution_id so scoping and erasure checks match the tree.
      ...tenantAndRootOf(configurable),
    },
  };
  await target.saver.putWrites(at, kept, configurable.__pregel_task_id);
  return kept.map(([channel]) => channel);
}
