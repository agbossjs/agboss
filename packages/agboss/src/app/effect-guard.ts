import { AsyncLocalStorage } from "node:async_hooks";
import { IdempotencyError } from "../core/error-families/effect-errors.js";
import { portEffectOf, type ServiceEffectClass } from "../components/service-effect.js";
import { componentOf } from "../components/metadata.js";
import { InjectionToken, type Class, type Token } from "../components/injection.js";

/**
 * The run-time half of the effect check (#1459, ADR-0041, decisions 41, 48 & 57 of #1453): in an
 * `idempotent` tool, action or undo, every call on a service that says what it does is checked
 * against where it is made — the component's own body, the `execute` of a `runOnce`, the `send` of a
 * `sendOnce`, its `reconcile`, its `isDefiniteFailure`, a `fenced` call — by the matrix below.
 * `agboss check` reads the source for the same rule; this guard holds across any closure or module
 * the source walk cannot follow. It adds no store call and no model call: a scope stack in an
 * `AsyncLocalStorage` and a proxy on the services that carry a statement.
 *
 * | scope                          | permits                                           |
 * | ------------------------------ | ------------------------------------------------- |
 * | the component's own body       | pure, reads                                       |
 * | `runOnce` execute              | pure, reads, writes-db, writes-idempotent         |
 * | `sendOnce` send                | pure, reads, writes-external (at most one call)   |
 * | `sendOnce` reconcile, `poll`   | pure, reads                                       |
 * | `sendOnce` isDefiniteFailure   | pure                                              |
 * | `Idempotency.fenced`           | pure, reads, writes-idempotent                    |
 *
 * `reconcile`, `poll` and `isDefiniteFailure` are enforced for every component; the other scopes only
 * for an `idempotent` one — an `at-least-once` component says it repeats and is not wrapped. A
 * refusal throws before the service is called, and names the component, the port, the service, the
 * effect and the scope — never an argument or a result.
 */

/** The class of a step a guarded component declared. */
export type GuardedEffect = "read-only" | "idempotent" | "at-least-once" | undefined;

/** The tool, action or undo whose body is running. */
interface ComponentScope {
  readonly name: string;
  readonly effect: GuardedEffect;
}

/** Where inside an `Idempotency` call the code is. */
export type EffectScopeKind =
  "run-once" | "send" | "reconcile" | "is-definite-failure" | "fenced" | "poll";

interface EffectScope {
  readonly kind: EffectScopeKind;
  readonly name: string;
  /** `writes-external` calls made so far in a `send`. */
  externalWrites: number;
  isClosed: boolean;
}

const components = new AsyncLocalStorage<ComponentScope | undefined>();
const scopes = new AsyncLocalStorage<EffectScope | undefined>();

/** `work` as the body of the step `name`, declared `effect`. */
export function inComponent<T>(name: string, effect: GuardedEffect, work: () => T): T {
  // a body started in a body has its own scope: a child's, an undo's
  return components.run({ name, effect }, () => scopes.run(undefined, work));
}

/** `work` outside any component: a branch or a child launched from inside one is not in it. */
export function outsideComponent<T>(work: () => T): T {
  return components.run(undefined, () => scopes.run(undefined, work));
}

/** The scope the code runs in; none for the component's own body (or no component). */
const openScope = (): EffectScope | undefined => {
  const scope = scopes.getStore();
  return scope === undefined || scope.isClosed ? undefined : scope;
};

/** `work` as the callback of the `Idempotency` call `name` of `kind`; the scope closes once `work` settled. */
export function inEffectScope<T>(kind: EffectScopeKind, name: string, work: () => T): T {
  const scope: EffectScope = { kind, name, externalWrites: 0, isClosed: false };
  const close = (): void => {
    scope.isClosed = true;
  };
  let result: unknown;
  try {
    result = scopes.run(scope, work);
  } catch (error) {
    close();
    throw error;
  }
  if (!(result instanceof Promise)) {
    close();
    return result as T;
  }
  return result.finally(close) as T;
}

/** `IdempotencyError.NestedEffect` when `what` is called inside another `Idempotency` callback. */
export function assertNoEffectScope(what: string): void {
  const outer = openScope();
  if (outer === undefined) return;
  throw new IdempotencyError.NestedEffect({
    message: `${what} was called inside ${scopeText(outer.kind, outer.name)}: an effect is one callback at a time — nothing ran`,
    scope: outer.kind,
  });
}

function scopeText(kind: EffectScopeKind, name: string): string {
  const label: Readonly<Record<EffectScopeKind, string>> = {
    "run-once": "the execute of runOnce",
    send: "the send of sendOnce",
    reconcile: "the reconcile of sendOnce",
    "is-definite-failure": "the isDefiniteFailure of sendOnce",
    fenced: "Idempotency.fenced",
    poll: "a channel's poll",
  };
  return `${label[kind]} "${name}"`;
}

const PERMITS: Readonly<Record<EffectScopeKind | "body", readonly ServiceEffectClass[]>> = {
  body: ["pure", "reads"],
  "run-once": ["pure", "reads", "writes-db", "writes-idempotent"],
  send: ["pure", "reads", "writes-external"],
  reconcile: ["pure", "reads"],
  poll: ["pure", "reads"],
  "is-definite-failure": ["pure"],
  fenced: ["pure", "reads", "writes-idempotent"],
};

/** The scopes that are refused for every component, not only an `idempotent` one. */
const ALWAYS: ReadonlySet<EffectScopeKind | undefined> = new Set([
  "reconcile",
  "is-definite-failure",
  "poll",
]);

/** What a call is: whom it is on, as the refusal names it. */
export interface GuardedCall {
  /** The service's class name. */
  readonly service: string;
  /** The port the caller injected, when it did not inject the class. */
  readonly port?: string | undefined;
  readonly effect: ServiceEffectClass;
}

/** Whether a call is held where it is made: an `Idempotency` callback of a lookup always, any other only in an `idempotent` step. */
function isEnforced(
  component: ComponentScope | undefined,
  kind: EffectScopeKind | undefined,
): boolean {
  if (ALWAYS.has(kind)) return true;
  return component?.effect === "idempotent";
}

/** The refusal of a call: names only, never an argument or a result. */
function refusal(
  call: GuardedCall,
  component: ComponentScope | undefined,
  scope: EffectScope | undefined,
  isSecond: boolean,
): IdempotencyError.UnprotectedWrite {
  const at = scope === undefined ? "its own body" : scopeText(scope.kind, scope.name);
  const named = call.port === undefined ? call.service : `${call.port} of ${call.service}`;
  const second = isSecond ? ", a second external write of one sendOnce" : "";
  return new IdempotencyError.UnprotectedWrite({
    message: `${component?.name ?? "a step"} called ${named} (${call.effect}) in ${at}${second}: ${hintOf(call.effect)} — the call was refused, nothing was written`,
    component: component?.name,
    service: call.service,
    port: call.port,
    effect: call.effect,
    scope: scope?.kind ?? "body",
  });
}

/**
 * Throws `IdempotencyError.UnprotectedWrite` when `call` is not allowed where it is made; returns
 * otherwise. Nothing but names is in the error.
 */
export function guardCall(call: GuardedCall): void {
  const component = components.getStore();
  const scope = openScope();
  if (!isEnforced(component, scope?.kind)) return;
  const isSecond = countsAsSecondExternal(scope, call);
  if (!PERMITS[scope?.kind ?? "body"].includes(call.effect) || isSecond)
    throw refusal(call, component, scope, isSecond);
}

/** Counts an external write of a `sendOnce`'s `send` and says whether it is a second one: a `send` makes one. */
function countsAsSecondExternal(scope: EffectScope | undefined, call: GuardedCall): boolean {
  if (scope?.kind !== "send" || call.effect !== "writes-external") return false;
  scope.externalWrites += 1;
  return scope.externalWrites > 1;
}

const LOOKUP_HINT = "a lookup reads only; no write runs in it";

const HINTS: Readonly<Record<ServiceEffectClass, string>> = {
  "writes-db": "a write of the application's database goes inside Idempotency.runOnce",
  "writes-external": "a call that leaves the system goes inside Idempotency.sendOnce's send, once",
  "writes-idempotent": "a naturally idempotent write goes inside Idempotency.fenced or runOnce",
  reads: LOOKUP_HINT,
  pure: LOOKUP_HINT,
};

const hintOf = (effect: ServiceEffectClass): string => HINTS[effect];

/** What an MCP server or an A2A agent says of itself; silence is writing. */
function externalStatement(meta: {
  readonly effect?: ServiceEffectClass | undefined;
}): GuardedStatement {
  return { effect: meta.effect ?? "writes-external", label: undefined };
}

/** What a class says of itself: a port's, a service's, an MCP server's or an A2A agent's own. */
function classStatement(token: Class): GuardedStatement | undefined {
  const port = portEffectOf(token);
  if (port?.effect !== undefined) return { effect: port.effect, label: token.name };
  const meta = componentOf(token);
  if (meta?.kind === "mcp-server" || meta?.kind === "a2a-agent")
    return externalStatement(meta.meta);
  const effect = meta?.kind === "injectable" ? meta.meta.effect : undefined;
  return effect === undefined ? undefined : { effect, label: undefined };
}

/** What a consumer of `token` is told the effect is: the port's, the token's, the service's own; none: not guarded. */
export function statementOfToken(token: Token): GuardedStatement | undefined {
  if (token instanceof InjectionToken) {
    const effect = token.statement?.effect;
    return effect === undefined ? undefined : { effect, label: undefined };
  }
  // a value token or an `EnvContract` is in no registry: nothing found, nothing guarded
  return classStatement(token as Class);
}

/** A statement a consumer is held to: the effect and the port that carries it. */
export interface GuardedStatement {
  readonly effect: ServiceEffectClass;
  readonly label: string | undefined;
}

const proxies = new WeakMap<object, Map<string, object>>();

/** The per-tool effect of an MCP server's `call(tool, …)`: the tool's override, else the server's. */
function mcpToolEffect(
  cls: Class,
  fallback: ServiceEffectClass,
  tool: unknown,
): ServiceEffectClass {
  const meta = componentOf(cls);
  const override =
    meta?.kind === "mcp-server" && typeof tool === "string"
      ? meta.meta.toolEffects?.[tool]
      : undefined;
  return (override as ServiceEffectClass | undefined) ?? fallback;
}

/**
 * The instance of a service behind the guard of `statement`: every method call is checked by
 * `guardCall` first, then made on the instance itself (its private state intact). A `pure` service
 * and one that says nothing are returned as they are. One proxy per (instance, port).
 */
export function guarded<T>(instance: T, token: Token, statement: GuardedStatement | undefined): T {
  if (statement === undefined || statement.effect === "pure") return instance;
  if (typeof instance !== "object" || instance === null) return instance;
  const key = JSON.stringify([statement.label, statement.effect]);
  const known = proxies.get(instance)?.get(key);
  if (known !== undefined) return known as T;
  const service = (instance as { constructor: { name: string } }).constructor.name;
  const proxy = new Proxy(instance, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]): unknown => {
        const effect =
          property === "call"
            ? mcpToolEffect(token as Class, statement.effect, args[0])
            : statement.effect;
        guardCall({ service, port: statement.label, effect });
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  const byKey = proxies.get(instance) ?? new Map<string, object>();
  byKey.set(key, proxy);
  proxies.set(instance, byKey);
  return proxy;
}
