import { byName } from "../core/order.js";
import { ComponentKind } from "../flow/runtime/records.js";
import type { RuntimeGraph } from "../flow/runtime/graph-model.js";
import { depsOf } from "../a2a/a2a-effect-reach.js";
import { allowancesOf, type Allowance } from "../components/allowances.js";
import { InjectionToken, tokenName, type Class, type Token } from "../components/injection.js";
import { componentOf } from "../components/metadata.js";
import { portEffectOf, type RecordedServiceEffect } from "../components/service-effect.js";

/**
 * The effect of every tool and action of a workflow and of the services they reach (#1459, AC6),
 * as `agboss describe` prints it and `describe --json` and `configHash` carry it: what a repeat of
 * each step does — `idempotent`, `read-only`, or `at-least-once` with the reason its author gave —
 * and what each service, port, token, MCP server and A2A agent says it does (`reads`,
 * `writes-idempotent` with its reason, …). The allowances a class gave (`@AllowAmbientEffects`) are
 * listed with it: a reviewed fact of the build.
 */

/** The kinds of what carries a statement. */
export type EffectKind =
  "tool" | "action" | "service" | "port" | "token" | "mcp-server" | "a2a-agent";

/** One statement: a step's or a service's. */
export interface EffectSnapshot {
  readonly name: string;
  readonly kind: EffectKind;
  /** What it says; none for a step that says nothing. */
  readonly effect?: string;
  /** Why a repeat is acceptable (a step), or what makes a write harmless (`writes-idempotent`). */
  readonly reason?: string;
  /** What the class allowed (`@AllowAmbientEffects`), with the reason given. */
  readonly allowances?: readonly Allowance[];
}

const entry = (
  name: string,
  kind: EffectKind,
  statement: { readonly effect?: string | undefined; readonly reason?: string | undefined },
  cls?: Token,
): EffectSnapshot => {
  const allowances = typeof cls === "function" ? allowancesOf(cls) : [];
  return {
    name,
    kind,
    ...(statement.effect === undefined ? {} : { effect: statement.effect }),
    ...(statement.reason === undefined ? {} : { reason: statement.reason }),
    ...(allowances.length === 0 ? {} : { allowances }),
  };
};

/** What a service-like token says, and which kind it is; none for a token that carries no statement. */
interface Stated {
  readonly kind: EffectKind;
  readonly statement: RecordedServiceEffect | undefined;
}

/** What a class says: a service, if it says something; an MCP server or an A2A agent always; else a port. */
function classStatement(cls: Class): Stated | undefined {
  const meta = componentOf(cls);
  if (meta?.kind === "injectable")
    return meta.meta.effect === undefined ? undefined : { kind: "service", statement: meta.meta };
  if (meta?.kind === "mcp-server") return { kind: "mcp-server", statement: meta.meta };
  if (meta?.kind === "a2a-agent") return { kind: "a2a-agent", statement: meta.meta };
  const port = portEffectOf(cls);
  return port === undefined ? undefined : { kind: "port", statement: port };
}

function statementOf(token: Token): Stated | undefined {
  if (token instanceof InjectionToken)
    return token.statement === undefined
      ? undefined
      : { kind: "token", statement: token.statement };
  return typeof token === "function" ? classStatement(token) : undefined;
}

/** The services a set of steps reach through `deps` and say something: a statement stops the walk, as it does in the check. */
function servicesOf(steps: readonly Token[]): EffectSnapshot[] {
  const found = new Map<string, EffectSnapshot>();
  const seen = new Set<Token>();
  const visit = (token: Token): void => {
    if (seen.has(token)) return;
    seen.add(token);
    const stated = statementOf(token);
    // a service with no statement that allowed something is listed too: an allowance is a reviewed fact
    if (stated === undefined && typeof token === "function" && allowancesOf(token).length > 0)
      found.set(`service:${tokenName(token)}`, entry(tokenName(token), "service", {}, token));
    if (stated !== undefined) {
      found.set(
        `${stated.kind}:${tokenName(token)}`,
        entry(tokenName(token), stated.kind, stated.statement ?? {}, token),
      );
      return;
    }
    for (const dep of depsOf(token)) visit(dep);
  };
  for (const step of steps) for (const dep of depsOf(step)) visit(dep);
  return [...found.values()];
}

/** The statements of a graph's actions, its agents' tools and the services they reach, each once, sorted by name. */
export function effectsOfGraph(graph: RuntimeGraph): readonly EffectSnapshot[] {
  const found = new Map<string, EffectSnapshot>();
  const steps: Token[] = [];
  for (const node of graph.nodes.values()) {
    const { declaration } = node;
    if (declaration.kind === ComponentKind.Action) {
      found.set(node.id, entry(node.id, "action", declaration.options, node.component));
      steps.push(node.component);
    }
    if (declaration.kind !== ComponentKind.Agent) continue;
    for (const tool of declaration.options.tools ?? []) {
      const meta = componentOf(tool);
      if (meta?.kind !== "tool") continue;
      found.set(meta.meta.name, entry(meta.meta.name, "tool", meta.meta, tool));
      steps.push(tool);
    }
  }
  const all = [...found.values(), ...servicesOf(steps)];
  return all.sort((left, right) => byName(left.name, right.name) || byName(left.kind, right.kind));
}

/** `charge-action: idempotent`, `notify-tool: at least once — "a duplicate notice is acceptable"`, `Mailer: writes-external`. */
export function effectLine(snapshot: EffectSnapshot): string {
  const label =
    snapshot.effect === "at-least-once" ? "at least once" : (snapshot.effect ?? "undeclared");
  const reason = snapshot.reason === undefined ? "" : ` — ${JSON.stringify(snapshot.reason)}`;
  const allowed = (snapshot.allowances ?? []).map(
    (one) => ` [allows ${one.kind}: ${JSON.stringify(one.reason)}]`,
  );
  return `${snapshot.name}: ${label}${reason}${allowed.join("")}`;
}

/** The `effects` section of `describe`: one line per tool, action and service; none → no section. */
export function effectLines(graph: RuntimeGraph): string[] {
  const effects = effectsOfGraph(graph);
  return effects.length === 0 ? [] : ["effects", ...effects.map((one) => `  ${effectLine(one)}`)];
}
