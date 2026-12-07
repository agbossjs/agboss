import { ComponentKind } from "../flow/runtime/records.js";
import type { ApplicationOptions } from "../application/application.js";
import { Idempotency } from "../app/idempotency.js";
import { implementsContract } from "../components/container/registrations.js";
import { portEffectOf, isWriting, type ServiceEffectClass } from "../components/service-effect.js";
import { ComponentOptions } from "../components/component-options.js";
import { CONTEXT_TOKENS } from "../components/context-tokens.js";
import {
  createdClassesOf,
  InjectionToken,
  type Class,
  type Token,
} from "../components/injection.js";
import { componentOf } from "../components/metadata.js";
import { withChildWorkflows } from "../flow/analyse/child-workflow.js";
import { declarationOf } from "../flow/decorators/declaration.js";
import { Clock, IdGenerator, StoreClock } from "../infrastructure/clock.js";
import { CONTAINER_DEFAULTS } from "../infrastructure/contracts.js";
import { FencedEffectRepository } from "../infrastructure/fenced-effect.repository.js";

/** The tokens whose use changes things outside the run: a fenced effect, a call that leaves. */
const EFFECT_TOKENS: ReadonlySet<Token> = new Set<Token>([Idempotency, FencedEffectRepository]);

/** The declared `deps` of a token, any kind (a node's options, a component's meta); none for others. */
export function depsOf(token: Token): readonly Token[] {
  const declared = declarationOf(token)?.options ?? componentOf(token)?.meta;
  const deps: unknown = declared !== undefined && "deps" in declared ? declared.deps : undefined;
  // a decorator records `deps` as the tokens it was given
  // Stryker disable next-line ArrayDeclaration: a text in place of no deps is a token of nothing
  return Array.isArray(deps) ? (deps as readonly Token[]) : [];
}

/**
 * What a token says it does (#1459): an `InjectionToken`'s, an abstract port's (`@Port`), a service's,
 * an MCP server's or an A2A agent's. An MCP server or an A2A agent that says nothing counts as
 * `writes-external` (fail closed); any other token that says nothing is pure.
 */
export function declaredEffectOf(token: Token): ServiceEffectClass | undefined {
  if (token instanceof InjectionToken) return token.statement?.effect;
  // a value token or an `EnvContract` is in no registry (`WeakMap.get` returns `undefined`)
  return classEffectOf(token as Class);
}

interface McpEffectSummary {
  readonly effect: ServiceEffectClass;
  readonly isMixed: boolean;
}

/** What an `@McpServer` does across its declared tools and `toolEffects` (#1459, Decision 146). */
function mcpSummaryOf(meta: {
  readonly tools: Record<string, unknown>;
  readonly effect?: ServiceEffectClass | undefined;
  readonly toolEffects?: Readonly<Record<string, string>> | undefined;
}): McpEffectSummary {
  const fallback: ServiceEffectClass = meta.effect ?? "writes-external";
  const overrides = meta.toolEffects;
  const toolNames = Object.keys(meta.tools);
  if (toolNames.length === 0) return { effect: fallback, isMixed: false };
  const effective = toolNames.map((name) =>
    overrides !== undefined && Object.hasOwn(overrides, name)
      ? (overrides[name] as ServiceEffectClass)
      : fallback,
  );
  const firstWrite = effective.find((one) => isWriting(one));
  if (firstWrite === undefined) return { effect: "reads", isMixed: false };
  return {
    effect: effective.includes("writes-external") ? "writes-external" : firstWrite,
    isMixed: effective.some((one) => !isWriting(one)),
  };
}

/** Whether `token` is a mixed `@McpServer` (at least one reading tool and at least one writing tool). */
export function isMixedMcpServer(token: Token): boolean {
  const meta = componentOf(token);
  return meta?.kind === "mcp-server" && mcpSummaryOf(meta.meta).isMixed;
}

/** Whether `token` is a self-fenced `writes-idempotent` `@Port` (`fenced: true`) or `@Injectable` (`Idempotency` in `deps`). */
function isSelfFenced(token: Token): boolean {
  const port = portEffectOf(token as Class);
  if (port !== undefined) return port.effect === "writes-idempotent" && port.fenced === true;
  const meta = componentOf(token);
  return (
    meta?.kind === "injectable" &&
    meta.meta.effect === "writes-idempotent" &&
    meta.meta.deps.includes(Idempotency)
  );
}

/** What a class says: a service's, an MCP server's or an A2A agent's own, a port's. */
function classEffectOf(cls: Class): ServiceEffectClass | undefined {
  const meta = componentOf(cls);
  if (meta?.kind === "injectable") return meta.meta.effect;
  if (meta?.kind === "a2a-agent") return meta.meta.effect ?? "writes-external";
  if (meta?.kind === "mcp-server") return mcpSummaryOf(meta.meta).effect;
  return portEffectOf(cls)?.effect;
}

/** Whether a token is a service, a port or a token that says what it does: what it reaches is trusted. */
const isDeclared = (token: Token): boolean => declaredEffectOf(token) !== undefined;

/**
 * Whether a token changes things outside the run: an effect store, `OutboundCalls`, or a service,
 * port, token, MCP server or A2A agent that says it writes.
 */
const isEffect = (token: Token): boolean =>
  EFFECT_TOKENS.has(token) || isWriting(declaredEffectOf(token));

/**
 * The classes an application can bind to a port: its providers and services, and those of its
 * workflows. A dependency on a port reaches whichever of them implements it.
 */
export function boundClassesOf(options: ApplicationOptions): readonly Class[] {
  const entries = (list: readonly unknown[] | undefined): readonly Class[] =>
    createdClassesOf((list ?? []) as Parameters<typeof createdClassesOf>[0]);
  const workflows = withChildWorkflows(options.workflows).flatMap((workflow) => {
    const declared = declarationOf(workflow);
    return declared?.kind === ComponentKind.Workflow
      ? [...entries(declared.options.providers), ...entries(declared.options.services)]
      : [];
  });
  return [...entries(options.providers), ...entries(options.services), ...workflows];
}

/** The tokens the container itself provides to every application: the clocks, the contexts, the options of the components (#1318c). */
const CORE_TOKENS: ReadonlySet<Token> = new Set<Token>([
  Clock,
  ComponentOptions,
  StoreClock,
  IdGenerator,
  ...CONTEXT_TOKENS,
]);

/** The bound classes that are `dep`, extend it, or name it in `injectAs`; none for a value token. */
const implementersOf = (dep: Token, bound: readonly Class[]): readonly Class[] =>
  // a value token and a function with no prototype have no class to implement
  typeof (dep as { prototype?: unknown }).prototype === "object"
    ? bound.filter((cls) => cls !== dep && implementsContract(cls, dep as Class))
    : [];

/** A core token, or a class that extends one (an application's own `ExecutionContext`). */
const isCoreToken = (dep: Class): boolean =>
  CORE_TOKENS.has(dep) ||
  // every core token is a class (the contexts are three classes), though `Token` also names values
  [...CORE_TOKENS].some((core) => dep.prototype instanceof (core as Class));

/**
 * Whether a dependency is a class that nothing says what it is: no decorator and no bound class
 * that implements it — a port whose implementation cannot be seen, so (fail closed) an effect.
 */
const isUnresolvedPort = (dep: Token, bound: readonly Class[]): dep is Class =>
  typeof dep === "function" &&
  componentOf(dep) === undefined &&
  declarationOf(dep) === undefined &&
  !EFFECT_TOKENS.has(dep) &&
  !isCoreToken(dep) &&
  !CONTAINER_DEFAULTS.has(dep) &&
  implementersOf(dep, bound).length === 0;

/**
 * The first effect `token`'s `deps` reach, through the tokens it injects and, for a port, the
 * classes bound to it (`injectAs`, a subclass); `undefined` for none. A port nothing bound
 * implements counts as the effect itself.
 */
export function effectOf(
  token: Token,
  bound: readonly Class[],
  seen = new Set<Token>(),
): Token | undefined {
  for (const dep of depsOf(token)) {
    if (seen.has(dep)) continue;
    seen.add(dep);
    const found = effectBehind(dep, bound, seen);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** The effect a dependency is, is bound to, or reaches through its own `deps`. */
function effectBehind(dep: Token, bound: readonly Class[], seen: Set<Token>): Token | undefined {
  if (isEffect(dep)) return dep;
  // a service, port or token that says what it does is trusted: what it reaches is its own business
  if (isDeclared(dep)) return undefined;
  if (isUnresolvedPort(dep, bound)) return dep;
  for (const impl of implementersOf(dep, bound)) {
    if (isEffect(impl)) return impl;
    if (isDeclared(impl)) continue;
    // `effectOf` marks every dep it walks, so an implementation reached twice adds nothing
    const viaImpl = effectOf(impl, bound, seen);
    if (viaImpl !== undefined) return viaImpl;
  }
  return effectOf(dep, bound, seen);
}

/**
 * Every effect `token`'s `deps` reach (#1459), in the order met, each once — what `effectOf` stops
 * at the first of. The effect check (`[effect.*]`) reads it: a `"read-only"` class reaches none, an
 * `"idempotent"` one reaches a protecting one.
 */
export function effectsOf(token: Token, bound: readonly Class[]): readonly Token[] {
  const found = new Set<Token>();
  const seen = new Set<Token>();
  const addEffect = (target: Token): void => {
    found.add(target);
    if (isSelfFenced(target)) found.add(Idempotency);
  };
  const walk = (from: Token): void => {
    for (const dep of depsOf(from)) {
      if (seen.has(dep)) continue;
      seen.add(dep);
      visit(dep);
    }
  };
  const visit = (dep: Token): void => {
    if (isEffect(dep)) {
      addEffect(dep);
      return;
    }
    // trusted: a statement stands for everything below it
    if (isDeclared(dep)) return;
    if (isUnresolvedPort(dep, bound)) {
      found.add(dep);
      return;
    }
    for (const impl of implementersOf(dep, bound)) {
      if (isEffect(impl)) addEffect(impl);
      else if (!isDeclared(impl)) walk(impl);
    }
    walk(dep);
  };
  walk(token);
  return [...found];
}
