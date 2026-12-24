import type { KnownContexts } from "../flow/context/context-values.js";
import { currentFrame, rootFactsOf } from "../flow/context/frame.js";
import { inTenantOf } from "../flow/context/tenant-scope.js";
import { observerReading } from "../dto/observer-reading.js";
import { isWalkable } from "../dto/plain.js";
import { observerScopeOf, shownOf } from "./observed-value.js";
import { ObservedWalk, walkedNow } from "./observed-walk.js";
import type { PiiRuntime } from "./runtime.js";
import { NO_SHAPES } from "./sensitive-shapes.js";
import { HIDDEN_TEXT } from "./text-reading.js";

/**
 * What an observer is told of an event: the policies' mask, and the values the event's own execution holds under `sensitive`
 * context fields. A mask belongs to a workflow and the values to an execution, so they are looked up at each event: from the
 * step it is told in, or from what the event was made of. An event of an execution whose values nobody here knows is told
 * without its texts: who and what, never a text that may hold one.
 */

/** Where an event made outside a step carries its execution's contexts to the mask; no observer of a project sees it. */
const CONTEXTS = Symbol("the contexts of an event's execution");

/** What an event made outside a step is spread from: the contexts of its execution, when they are known. */
export const eventContextsOf = (contexts: KnownContexts | undefined): object =>
  contexts === undefined ? {} : { [CONTEXTS]: contexts };

/** The fields that say which execution, component and decision an event is about: ids and names of the code, amounts and times. */
const KEPT: ReadonlySet<string> = new Set([
  ...[
    "executionId",
    "parentExecutionId",
    "rootExecutionId",
    "threadId",
    "tenantId",
    "workflow",
    "step",
  ],
  ...["origin", "name", "finish", "spend", "start", "dimension", "basis", "holdReason", "steerId"],
  ...["outcome", "targetAgent", "consumedBy", "consumedByExecutionId", "target", "previousTarget"],
  ...["channel", "previousChannel", "expiresAt", "previousExpiresAt"],
]);

/** A value with every text in it hidden, its shape and its classes kept. */
function sealed(value: unknown): unknown {
  const reading = observerReading();
  const scope = observerScopeOf(undefined);
  const own = (part: unknown): unknown => shownOf(part, scope(), NO_SHAPES, reading);
  return walkedNow(
    new ObservedWalk(own, reading.texts, new Set()).value(own(value)),
    () => HIDDEN_TEXT,
  );
}

const sealedEvent = (event: object): object =>
  Object.fromEntries(
    Object.entries(event).map(([key, item]) => [key, KEPT.has(key) ? item : sealed(item)]),
  );

/** The contexts of the step the event is told in, when the step is of the event's own tree. */
function stepContextsOf(event: object): KnownContexts | undefined {
  const execution = currentFrame()?.execution;
  if (execution === undefined || !("rootExecutionId" in event)) return undefined;
  if (rootFactsOf(execution).executionId !== event.rootExecutionId) return undefined;
  // the tenant's values are its fields, whatever class holds them
  const fields: unknown = Object.fromEntries(Object.entries(execution.tenant));
  const { tenantId, weight } = execution.tenant;
  const tenant = { ...(fields as object), tenantId, weight };
  return { tenant, execution: execution.values };
}

const givenContextsOf = (event: object): KnownContexts | undefined =>
  CONTEXTS in event ? (event[CONTEXTS] as KnownContexts) : undefined;

type EventPii = Pick<PiiRuntime, "observability" | "observabilityOf" | "hasSensitiveContexts">;

/** The mask of the events of a workflow's executions. */
export const executionEventMaskOf =
  (pii: EventPii) =>
  (event: unknown): Promise<unknown> =>
    inTenantOf(event, () => {
      if (!isWalkable(event)) return pii.observability.value(event);
      // without the contexts it carries: they are the mask's, never the observer's
      const told = Object.fromEntries(Object.entries(event));
      if (pii.hasSensitiveContexts !== true || !("executionId" in event))
        return pii.observability.value(told);
      const contexts = givenContextsOf(event) ?? stepContextsOf(event);
      return contexts === undefined
        ? pii.observability.value(sealedEvent(told))
        : pii.observabilityOf(contexts).value(told);
    });
