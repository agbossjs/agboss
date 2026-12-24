import type { Class } from "../components/injection.js";
import { ExecutionOperation } from "../core/observability.js";
import { checkedCallerId } from "../flow/context/context-values.js";
import { contextValuesOf } from "../flow/context/runtime-contexts.js";
import { meshContextValuesOf } from "../mesh/mesh-context-values.js";
import { isNewThread } from "../run/thread.js";
import type { ExecutionContextValues } from "../flow/context/context-values.js";
import type { EnqueueOptions } from "./enqueue-types.js";
import type { ExecutionRequest } from "./run-events.js";
import type { EnqueueParts } from "./enqueue-parts.js";
import { checkedStart } from "./starts.js";
import type { ExecutionOptions } from "./types.js";

/** What the checks of an enqueue found: the start and its validated input, the context values, who asks and for which tenant. */
export interface CheckedEnqueue {
  readonly name: string;
  readonly input: unknown;
  readonly contexts: ExecutionContextValues;
  readonly access: { readonly tenantId: string; readonly ownerId: string | undefined };
}

/** The request an enqueue refused is observed as: its thread and the tenant it named (unchecked: a rejection names it only when it is a string). */
export const requestOf = (call: EnqueueOptions): ExecutionRequest => {
  const named = (call.tenant as { readonly tenantId?: unknown } | undefined)?.tenantId;
  return {
    operation: ExecutionOperation.Enqueue,
    threadId: call.threadId,
    tenantId: typeof named === "string" ? named : undefined,
  };
};

/**
 * The checks of an enqueue, before anything is written: the app is accepting, the owner is a key's text, the input is the
 * start's, its inline files fit the caps, the context values are valid (and the deadline and call chain of a mesh request
 * kept with them), and a thread the caller named is theirs (`ExecutionError.ThreadOwnerMismatch`) or new.
 */
export async function checkedRequest(
  parts: EnqueueParts,
  start: Class,
  input: unknown,
  call: EnqueueOptions,
): Promise<CheckedEnqueue> {
  parts.accepting();
  checkedCallerId("ExecutionOptions", "ownerId", call.ownerId);
  const valid = checkedStart(start, input, parts.graph);
  parts.inline.check(valid.input);
  const options = call as ExecutionOptions;
  const given = contextValuesOf(parts.contexts, options);
  const values = meshContextValuesOf(given, options, parts.clock.now());
  const access = { tenantId: values.tenant.tenantId, ownerId: call.ownerId };
  // a given id the tenant has must be the caller's own thread; one it has not is created for the root (`enqueue.ts`)
  if (call.threadId !== undefined)
    await isNewThread(parts.deps.turns, parts.deps.config.name, {
      ...access,
      threadId: call.threadId,
    });
  return { ...valid, contexts: values, access };
}
