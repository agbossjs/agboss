import { violation, type RuleViolation } from "../graph/rule-error.js";
import { injectAsOf, type Class } from "./injection.js";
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

/** The ports a bound class serves that say more than the class does. */
function portViolations(cls: Class, own: RecordedServiceEffect | undefined): RuleViolation[] {
  const impl = own?.effect ?? "pure";
  if (!isServiceEffect(impl)) return [];
  return injectAsOf(cls).flatMap((port) => {
    const declared = portEffectOf(port)?.effect;
    if (declared === undefined || covers(impl, declared)) return [];
    return [
      violation(
        "effect.port-incompatible",
        `${cls.name} says ${impl} but serves ${port.name}, which says ${declared} — an implementation says at least what each port it serves says`,
        [cls.name],
      ),
    ];
  });
}

/** The problems of what a service, an MCP server or an A2A agent says of itself, and of the ports it serves. */
export function serviceViolations(bound: readonly Class[]): RuleViolation[] {
  return bound.flatMap((cls) => {
    const own = bornStatementOf(cls);
    return [...ownStatementViolations(cls, own), ...portViolations(cls, own)];
  });
}
