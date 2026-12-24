import { AsyncLocalStorage } from "node:async_hooks";
import { currentFrame, type Frame } from "./frame.js";

/**
 * Whose data the work at hand is. A step's frame says it; work on an execution outside any step — its records, history, events and
 * log lines, a person's reply, a listing — opens `inTenant(tenantId, work)`. What a token of `tokenize()` and the surrogate of a key
 * are bound to, so that nobody tells from the records of two tenants that they hold one value.
 */
interface TenantScope {
  readonly tenantId: string;
  /** The frame the scope was opened in: a frame opened inside the scope is nearer to the work than the scope. */
  readonly frame: Frame | undefined;
}

const storage = new AsyncLocalStorage<TenantScope>();

/** Runs `work` as work on the data of `tenantId`. */
export const inTenant = <T>(tenantId: string, work: () => T): T =>
  storage.run({ tenantId, frame: currentFrame() }, work);

/** Runs `work` as work on the data of the tenant that `subject` (an event) names; one that names none changes nothing. */
export function inTenantOf<T>(subject: unknown, work: () => T): T {
  const isNamed = typeof subject === "object" && subject !== null && "tenantId" in subject;
  return isNamed && typeof subject.tenantId === "string"
    ? inTenant(subject.tenantId, work)
    : work();
}

/** The tenant of the work at hand: the nearest of the scope and the step's frame; `""` outside both (an application's own line). */
export function workTenantId(): string {
  const scope = storage.getStore();
  const frame = currentFrame();
  const isInScope = scope !== undefined && (frame === undefined || frame === scope.frame);
  return isInScope ? scope.tenantId : (frame?.execution.tenant.tenantId ?? "");
}

/** What an observer is told of an event: through `mask`, as the data of the tenant the event names, wherever it is told. */
export const eventMaskOf =
  (mask: { value(event: unknown): Promise<unknown> }) =>
  (event: unknown): Promise<unknown> =>
    inTenantOf(event, () => mask.value(event));
