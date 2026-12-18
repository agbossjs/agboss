import { AsyncLocalStorage } from "node:async_hooks";
import { Idempotency } from "./idempotency.js";
import { IdempotencyError } from "../core/error-families/effect-errors.js";
import { isWriting, portEffectOf, type ServiceEffectClass } from "../components/service-effect.js";
import { componentOf } from "../components/metadata.js";
import { InjectionToken, type Class, type Token } from "../components/injection.js";
import { dryRunWrite } from "./dry-run-service.js";

/**
 * The run-time half of the effect check (#1459, ADR-0041, decisions 41, 48, 57 & 146): in an
 * `idempotent` or `read-only` tool, action or undo, every call on a service that says what it does is
 * checked against where it is made — the component's own body, `runOnce`, `sendOnce` (`send`,
 * `reconcile`, `isDefiniteFailure`), `fenced` or `poll` — before the service runs.
 */

/** The class of a step a guarded component declared. */
export type GuardedEffect = "read-only" | "idempotent" | "at-least-once" | undefined;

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
  externalWrites: number;
  isClosed: boolean;
}

const components = new AsyncLocalStorage<ComponentScope | undefined>();
const scopes = new AsyncLocalStorage<EffectScope | undefined>();

/** `work` as the body of the step `name`, declared `effect`. */
export const inComponent = <T>(name: string, effect: GuardedEffect, work: () => T): T =>
  components.run({ name, effect }, () => scopes.run(undefined, work));

/** `work` outside any component: a branch or a child launched from inside one is not in it. */
export const outsideComponent = <T>(work: () => T): T =>
  components.run(undefined, () => scopes.run(undefined, work));

const openScope = (): EffectScope | undefined =>
  scopes.getStore()?.isClosed === false ? scopes.getStore() : undefined;

/** `work` as the callback of the `Idempotency` call `name` of `kind`; the scope closes once `work` settled. */
export function inEffectScope<T>(kind: EffectScopeKind, name: string, work: () => T): T {
  const scope: EffectScope = { kind, name, externalWrites: 0, isClosed: false };
  const close = (): void => void (scope.isClosed = true);
  try {
    const result = scopes.run(scope, work);
    if (result instanceof Promise) return result.finally(close) as T;
    close();
    return result;
  } catch (error) {
    close();
    throw error;
  }
}

const SCOPE_LABELS: Readonly<Record<EffectScopeKind, string>> = {
  "run-once": "the execute of runOnce",
  send: "the send of sendOnce",
  reconcile: "the reconcile of sendOnce",
  "is-definite-failure": "the isDefiniteFailure of sendOnce",
  fenced: "Idempotency.fenced",
  poll: "a channel's poll",
};

const scopeText = (k: EffectScopeKind, n: string): string => `${SCOPE_LABELS[k]} "${n}"`;

/** `IdempotencyError.NestedEffect` when `what` is called inside another `Idempotency` callback. */
export function assertNoEffectScope(what: string): void {
  const outer = openScope();
  if (outer === undefined) return;
  throw new IdempotencyError.NestedEffect({
    message: `${what} was called inside ${scopeText(outer.kind, outer.name)}: an effect is one callback at a time — nothing ran`,
    scope: outer.kind,
  });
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

const ALWAYS = new Set<string | undefined>(["reconcile", "is-definite-failure", "poll"]);

/** What a call is: whom it is on, as the refusal names it. */
export interface GuardedCall {
  readonly service: string;
  readonly port?: string | undefined;
  readonly effect: ServiceEffectClass;
  readonly selfFenced?: boolean | undefined;
}

function isEnforced(component?: ComponentScope, kind?: EffectScopeKind): boolean {
  if (ALWAYS.has(kind)) return true;
  return component?.effect === "idempotent" || component?.effect === "read-only";
}

function isPermitted(call: GuardedCall, comp?: ComponentScope, scope?: EffectScope): boolean {
  const allowed = PERMITS[scope?.kind ?? "body"].includes(call.effect);
  if (comp?.effect === "read-only") return !isWriting(call.effect) && allowed;
  return call.selfFenced === true ? scope === undefined : allowed;
}

const LOOKUP_HINT = "a lookup reads only; no write runs in it";

const HINTS: Readonly<Record<ServiceEffectClass, string>> = {
  "writes-db": "a write of the application's database goes inside Idempotency.runOnce",
  "writes-external": "a call that leaves the system goes inside Idempotency.sendOnce's send, once",
  "writes-idempotent": "a naturally idempotent write goes inside Idempotency.fenced or runOnce",
  reads: LOOKUP_HINT,
  pure: LOOKUP_HINT,
};

function hintOf(call: GuardedCall, component: ComponentScope | undefined): string {
  if (component?.effect === "read-only" && isWriting(call.effect))
    return "a read-only step reads only; no write runs in it";
  if (call.selfFenced === true)
    return "a self-fenced service fences its own writes through Idempotency and is called in the step's own body";
  return HINTS[call.effect];
}

function refusal(
  c: GuardedCall,
  sec: boolean,
  comp?: ComponentScope,
  s?: EffectScope,
): IdempotencyError.UnprotectedWrite {
  const at = s === undefined ? "its own body" : scopeText(s.kind, s.name);
  const named = c.port === undefined ? c.service : `${c.port} of ${c.service}`;
  const second = sec ? ", a second external write of one sendOnce" : "";
  return new IdempotencyError.UnprotectedWrite({
    message: `${comp?.name ?? "a step"} called ${named} (${c.effect}) in ${at}${second}: ${hintOf(c, comp)} — the call was refused, nothing was written`,
    component: comp?.name,
    service: c.service,
    port: c.port,
    effect: c.effect,
    scope: s?.kind ?? "body",
  });
}

function countsAsSecondExternal(scope: EffectScope | undefined, call: GuardedCall): boolean {
  if (scope?.kind !== "send" || call.effect !== "writes-external") return false;
  scope.externalWrites += 1;
  return scope.externalWrites > 1;
}

/** Whether the guard checks a call made here: the step's own statement or the `Idempotency` callback it is in (#1620). */
export const isGuardEnforced = (): boolean => isEnforced(components.getStore(), openScope()?.kind);

/** Throws `IdempotencyError.UnprotectedWrite` when `call` is not allowed where it is made. */
export function guardCall(call: GuardedCall): void {
  const component = components.getStore();
  const scope = openScope();
  if (!isEnforced(component, scope?.kind)) return;
  const isSecond = countsAsSecondExternal(scope, call);
  if (!isPermitted(call, component, scope) || isSecond)
    throw refusal(call, isSecond, component, scope);
}

/** A statement a consumer is held to: the effect and the port that carries it. */
export interface GuardedStatement {
  readonly effect: ServiceEffectClass;
  readonly label: string | undefined;
  readonly selfFenced?: boolean | undefined;
}

const makeStatement = (
  e: ServiceEffectClass,
  label: string | undefined,
  sf: boolean,
): GuardedStatement => ({ effect: e, label, ...(sf ? { selfFenced: true } : {}) });

function portStatement(token: Class): GuardedStatement | undefined {
  const port = portEffectOf(token);
  if (port?.effect === undefined) return undefined;
  const sf = port.effect === "writes-idempotent" && port.fenced === true;
  return makeStatement(port.effect, token.name, sf);
}

function classStatement(token: Class): GuardedStatement | undefined {
  const fromPort = portStatement(token);
  if (fromPort !== undefined) return fromPort;
  const meta = componentOf(token);
  if (meta === undefined) return undefined;
  if (meta.kind === "mcp-server" || meta.kind === "a2a-agent")
    return makeStatement(meta.meta.effect ?? "writes-external", undefined, false);
  if (meta.kind !== "injectable" || meta.meta.effect === undefined) return undefined;
  const selfFenced =
    meta.meta.effect === "writes-idempotent" && meta.meta.deps.includes(Idempotency);
  return makeStatement(meta.meta.effect, undefined, selfFenced);
}

/** What a consumer of `token` is told the effect is: the port's, the token's, the service's own; none: not guarded. */
export function statementOfToken(token: Token): GuardedStatement | undefined {
  if (!(token instanceof InjectionToken)) return classStatement(token as Class);
  const effect = token.statement?.effect;
  return effect === undefined ? undefined : makeStatement(effect, undefined, false);
}

const proxies = new WeakMap<object, Map<string, object>>();

function mcpToolEffect(cls: Class, fb: ServiceEffectClass, tool: unknown): ServiceEffectClass {
  const m = componentOf(cls);
  const t = m?.kind === "mcp-server" ? m.meta.toolEffects : undefined;
  const hit = t !== undefined && typeof tool === "string" && Object.hasOwn(t, tool);
  return ((hit ? t[tool] : undefined) as ServiceEffectClass | undefined) ?? fb;
}

/** The instance of a service behind the guard of `statement`; `pure` and unstated return as-is. */
export function guarded<T>(instance: T, token: Token, statement: GuardedStatement | undefined): T {
  if (statement === undefined || statement.effect === "pure") return instance;
  if (typeof instance !== "object" || instance === null) return instance;
  const key = JSON.stringify([statement.label, statement.effect, Boolean(statement.selfFenced)]);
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
        const call = { service, port: statement.label, effect, selfFenced: statement.selfFenced };
        const answered = dryRunWrite(call, token as Class, property, args);
        if (answered !== undefined) return answered;
        guardCall(call);
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  const byKey = proxies.get(instance) ?? new Map<string, object>();
  byKey.set(key, proxy);
  proxies.set(instance, byKey);
  return proxy;
}
