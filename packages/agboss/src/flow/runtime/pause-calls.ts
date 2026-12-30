import { z } from "zod";
import { INTERRUPT } from "../../langchain-adapter/graph.js";
import type { BaseCheckpointSaver } from "../../langchain-adapter/checkpoints.js";
import { AsyncLocalStorageProviderSingleton } from "../../langchain-adapter/runnables.js";
import type { FrameSpec } from "../context/frame.js";
import { PauseStatus, type PauseRecord } from "../../infrastructure/pause-record.js";
import type { A2ACallRecord, CallRecorders } from "./a2a-calls.js";

/**
 * The calls to `@A2AAgent`s a step made before it paused (#1609): a step that stops at `interrupt()` writes no state, and
 * its channel is never asked again, so its records go into the checkpoint with the interrupt itself. The step reads them back
 * when it is entered again, and puts them in its next interrupt if it waits on. Best effort: a process that dies after the call
 * and before the interrupt, or the step, is stored leaves no record of it (its outbound call and its price are kept on their own).
 */

/** Where the A2A calls of a step's code are kept as they end: in `made`, told after what was made `before` it. */
export const a2aRecordersOf = (
  made: A2ACallRecord[],
  before?: CallRecorders["a2aCallsMade"],
): Required<Pick<CallRecorders, "recordA2ACall" | "a2aCallsMade">> => ({
  recordA2ACall: (record) => {
    made.push(record);
  },
  a2aCallsMade: () => [...(before?.() ?? []), ...made],
});

/**
 * What the interrupt of a pause carries: its id (the record has the rest), and the calls made on the way to it.
 * SECURITY: `a2aCalls` hold the raw input and output of the calls, `sensitive` fields too, as the checkpoint's state does: never
 * log this value, or the message of the `GraphInterrupt` it is in (LangGraph writes the whole value there). What leaves the run is
 * masked where a record or a span is shown.
 */
export interface PauseInterruptValue {
  readonly pauseId: string;
  /** Absent when the step made none. */
  readonly a2aCalls?: readonly A2ACallRecord[];
}

/** What the step in `frame` is interrupted with. */
export function pauseInterruptOf(pauseId: string, frame: FrameSpec): PauseInterruptValue {
  const a2aCalls = frame.services?.a2aCallsMade?.() ?? [];
  return a2aCalls.length === 0 ? { pauseId } : { pauseId, a2aCalls };
}

/** An interrupt as LangGraph keeps it, its value as this module put it there: its own records, read back as a checkpoint's are. */
const KeptInterrupt = z.object({
  value: z.object({ a2aCalls: z.array(z.custom<A2ACallRecord>()) }),
});

/** The task's node, its id and the namespace of the graph it is a node of, from the namespace it runs under (`…|<node>:<task id>`). */
function taskOf(namespace: string): { readonly taskId: string; readonly graphNamespace: string } {
  const at = namespace.lastIndexOf("|");
  return {
    taskId: namespace.slice(namespace.lastIndexOf(":") + 1),
    graphNamespace: namespace.slice(0, Math.max(at, 0)),
  };
}

/** The interrupts the running LangGraph task wrote to its checkpoint in an earlier pass. */
async function keptInterrupts(): Promise<readonly unknown[]> {
  // LangGraph boundary: its `configurable` is untyped; `interrupt()` reads the same one
  const config = AsyncLocalStorageProviderSingleton.getRunnableConfig() as
    { readonly configurable?: Readonly<Record<string, unknown>> } | undefined;
  const {
    __pregel_checkpointer: saver,
    checkpoint_ns: namespace,
    thread_id,
    tenant_id,
  } = config?.configurable ?? {};
  if (typeof saver !== "object" || saver === null || typeof namespace !== "string") return [];
  const { taskId, graphNamespace } = taskOf(namespace);
  const at = { thread_id, tenant_id, checkpoint_ns: graphNamespace };
  const tuple = await (saver as BaseCheckpointSaver).getTuple({ configurable: at });
  return (tuple?.pendingWrites ?? [])
    .filter(([writer, channel]) => writer === taskId && channel === INTERRUPT)
    .flatMap(([, , value]) => value);
}

/**
 * Records the calls the step made before `pause`, when it is entered again from it: its channel was asked in an earlier pass.
 * A pause inside a step's own graph goes up as the step's interrupt too, so each step takes the calls of its own key alone.
 */
export async function recordCallsBeforePause(
  { services, step }: FrameSpec,
  pause: Pick<PauseRecord, "status" | "isSent">,
): Promise<void> {
  const record = services?.recordA2ACall;
  const isAskedFirst = pause.status === PauseStatus.Pending && !pause.isSent;
  if (record === undefined || isAskedFirst) return;
  for (const kept of await keptInterrupts()) {
    const read = KeptInterrupt.safeParse(kept);
    if (!read.success) continue;
    read.data.value.a2aCalls
      .filter((call) => call.step.idempotencyKey === step.idempotencyKey)
      .forEach(record);
  }
}
