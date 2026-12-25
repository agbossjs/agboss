import { componentOf } from "../components/metadata.js";
import type { Token } from "../components/injection.js";
import { currentFrame, rootFactsOf } from "../flow/context/frame.js";
import { cancelFencedOf } from "./cancel-fenced.js";

/**
 * Refuses `what` in a step that runs once more after its execution was cancelled, only to learn what to undo (#1843): it may
 * read how its own calls ended and nothing else, for nobody undoes what it would begin now.
 */
export function assertNotForUndo(what: string): void {
  const frame = currentFrame();
  const lease = frame?.execution.lease;
  if (frame?.step.isForUndo !== true || lease === undefined) return;
  const refusal = cancelFencedOf({
    scopeKey: lease.scopeKey,
    tenantId: lease.tenantId,
    leaseExecutionId: lease.leaseExecutionId,
    rootExecutionId: rootFactsOf(frame.execution).executionId,
    token: lease.token ?? 0,
    name: what,
  });
  lease.cancelFound?.(refusal);
  throw refusal;
}

const refusing = new WeakMap<object, object>();

/** `service` as a component is given it, each of its methods refused in such a step: what it sends, nobody takes back. */
export function refusedForUndo<TService>(service: TService): TService {
  if (typeof service !== "object" || service === null) return service;
  const known = refusing.get(service);
  if (known !== undefined) return known as TService;
  const { name } = service.constructor;
  const proxy = new Proxy(service, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]): unknown => {
        assertNotForUndo(`${name}.${String(property)}`);
        return (value as (...given: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  refusing.set(service, proxy);
  return proxy;
}

/** Wraps a channel (directly or behind a port with a statement) so a re-run for an undo refuses it. */
export function channelRefusedForUndo<TService>(
  given: TService,
  instance: unknown,
  token: Token,
): TService {
  const isChannel =
    componentOf(token)?.kind === "channel" ||
    (typeof instance === "object" &&
      instance !== null &&
      componentOf(instance.constructor)?.kind === "channel");
  return isChannel ? refusedForUndo(given) : given;
}
