import { Idempotency } from "../app/idempotency.js";
import { depsOf, effectsOf } from "../a2a/a2a-effect-reach.js";
import { violation, type RuleViolation } from "../graph/rule-error.js";
import { injectAsOf, type Class, type Token } from "./injection.js";
import { componentOf } from "./metadata.js";
import {
  covers,
  isServiceEffect,
  portEffectOf,
  statementProblemOf,
  type RecordedServiceEffect,
} from "./service-effect.js";

/**
 * What a service, an MCP server, an A2A agent and the ports they serve say of themselves (#1459):
 * `[effect.reason-required]`, `[effect.invalid]` and `[effect.port-incompatible]`.
 */

/** What a bound class says: its own `effect` and `reason` (a service, an MCP server, an A2A agent). */
function bornStatementOf(cls: Class): RecordedServiceEffect | undefined {
  const meta = componentOf(cls);
  if (meta?.kind === "injectable" || meta?.kind === "mcp-server" || meta?.kind === "a2a-agent")
    return { effect: meta.meta.effect, reason: meta.meta.reason };
  return undefined;
}

/** The problem of a bound class's own statement; none when it is whole. */
function ownStatementViolations(
  cls: Class,
  own: RecordedServiceEffect | undefined,
): RuleViolation[] {
  const problem = statementProblemOf(own);
  if (problem === undefined) return [];
  const texts = {
    unknown: `${cls.name}'s effect is none of pure, reads, writes-idempotent, writes-db, writes-external`,
    "reason-required": `${cls.name} is writes-idempotent and says no reason — say what makes a repeat harmless`,
    "reason-unexpected": `${cls.name} takes a reason only with writes-idempotent`,
  };
  const code = problem === "reason-required" ? "effect.reason-required" : "effect.invalid";
  return [violation(code, texts[problem], [cls.name])];
}

/** Every `@Port` a class serves: its `injectAs` list and any `@Port` superclass it extends. */
function servedPortsOf(cls: Class): readonly Class[] {
  const ports = [...injectAsOf(cls)];
  for (
    let at: unknown = Object.getPrototypeOf(cls);
    typeof at === "function";
    at = Object.getPrototypeOf(at)
  ) {
    const parent = at as Class;
    if (portEffectOf(parent) !== undefined && !ports.includes(parent)) ports.push(parent);
  }
  return ports;
}

/** Every `@Port` class reached by the application's bound classes and steps. */
function portsInApplication(bound: readonly Class[], steps: readonly Class[]): readonly Class[] {
  const ports = new Set<Class>();
  const seen = new Set<Token>();
  const visit = (token: Token): void => {
    if (seen.has(token)) return;
    seen.add(token);
    if (typeof token === "function" && portEffectOf(token) !== undefined) ports.add(token);
    for (const dep of depsOf(token)) visit(dep);
  };
  for (const cls of bound) {
    visit(cls);
    for (const port of servedPortsOf(cls)) ports.add(port);
  }
  for (const step of steps) visit(step);
  return [...ports];
}

/** `[effect.invalid]` when a `@Port` sets `fenced` without `effect: "writes-idempotent"` or not `true`. */
function portOptionViolations(ports: readonly Class[]): RuleViolation[] {
  return ports.flatMap((port) => {
    const recorded = portEffectOf(port) as
      { readonly effect?: unknown; readonly fenced?: unknown } | undefined;
    if (recorded?.fenced === undefined) return [];
    if (recorded.effect === "writes-idempotent" && recorded.fenced === true) return [];
    return [
      violation(
        "effect.invalid",
        `${port.name} sets fenced, which belongs only as fenced: true on @Port({ effect: "writes-idempotent", reason, fenced: true })`,
        [port.name],
      ),
    ];
  });
}

/** The ports a bound class serves that say more than the class does, or require `Idempotency` it lacks. */
function portViolations(
  cls: Class,
  own: RecordedServiceEffect | undefined,
  bound: readonly Class[],
): RuleViolation[] {
  const impl = own?.effect ?? "pure";
  if (!isServiceEffect(impl)) return [];
  return servedPortsOf(cls).flatMap((port) => {
    const portStatement = portEffectOf(port);
    const declared = portStatement?.effect;
    if (declared === undefined) return [];
    if (!covers(impl, declared))
      return [
        violation(
          "effect.port-incompatible",
          `${cls.name} says ${impl} but serves ${port.name}, which says ${declared} — an implementation says at least what each port it serves says`,
          [cls.name],
        ),
      ];
    const needsIdempotency =
      declared === "writes-idempotent" &&
      (portStatement as { readonly fenced?: unknown }).fenced === true;
    if (!needsIdempotency || effectsOf(cls, bound).includes(Idempotency)) return [];
    return [
      violation(
        "effect.port-incompatible",
        `${cls.name} serves ${port.name} (fenced: true), which promises its implementation fences its own writes through Idempotency, but ${cls.name} reaches no Idempotency in deps`,
        [cls.name],
      ),
    ];
  });
}

/** The problems of what a service, an MCP server, an A2A agent or a port says of itself, and of the ports served. */
export function serviceViolations(
  bound: readonly Class[],
  steps: readonly Class[] = [],
): RuleViolation[] {
  const onBound = bound.flatMap((cls) => {
    const own = bornStatementOf(cls);
    return [...ownStatementViolations(cls, own), ...portViolations(cls, own, bound)];
  });
  return [...portOptionViolations(portsInApplication(bound, steps)), ...onBound];
}
