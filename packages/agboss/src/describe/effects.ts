import { ComponentKind } from "../flow/runtime/records.js";
import type { RuntimeGraph } from "../flow/runtime/graph-model.js";
import { componentOf } from "../components/metadata.js";
import type { StepEffectClass } from "../components/step-effect.js";

/**
 * The effect of every tool and action of a workflow (#1459, AC6), as `agboss describe` prints it and
 * `describe --json` and `configHash` carry it: what a repeat of each step does — `idempotent`,
 * `read-only`, or `at-least-once` with the reason its author gave.
 */

/** One step's statement. */
export interface EffectSnapshot {
  readonly name: string;
  readonly kind: "tool" | "action";
  readonly effect?: StepEffectClass;
  /** Why a repeat is acceptable: only an `at-least-once` step has one. */
  readonly reason?: string;
}

const entry = (
  name: string,
  kind: "tool" | "action",
  statement: { readonly effect?: StepEffectClass; readonly reason?: string },
): EffectSnapshot => ({
  name,
  kind,
  ...(statement.effect === undefined ? {} : { effect: statement.effect }),
  ...(statement.reason === undefined ? {} : { reason: statement.reason }),
});

/** The statements of a graph's actions and of its agents' tools, each once, sorted by name. */
export function effectsOfGraph(graph: RuntimeGraph): readonly EffectSnapshot[] {
  const found = new Map<string, EffectSnapshot>();
  for (const node of graph.nodes.values()) {
    const { declaration } = node;
    if (declaration.kind === ComponentKind.Action)
      found.set(node.id, entry(node.id, "action", declaration.options));
    if (declaration.kind !== ComponentKind.Agent) continue;
    for (const tool of declaration.options.tools ?? []) {
      const meta = componentOf(tool);
      if (meta?.kind === "tool")
        found.set(meta.meta.name, entry(meta.meta.name, "tool", meta.meta));
    }
  }
  return [...found.values()].sort((left, right) => left.name.localeCompare(right.name));
}

/** `charge-action: idempotent`, `notify-tool: at least once — "a duplicate notice is acceptable"`. */
export function effectLine(snapshot: EffectSnapshot): string {
  const label =
    snapshot.effect === "at-least-once" ? "at least once" : (snapshot.effect ?? "undeclared");
  return `${snapshot.name}: ${label}${snapshot.reason === undefined ? "" : ` — ${JSON.stringify(snapshot.reason)}`}`;
}

/** The `effects` section of `describe`: one line per tool and action; none → no section. */
export function effectLines(graph: RuntimeGraph): string[] {
  const effects = effectsOfGraph(graph);
  return effects.length === 0 ? [] : ["effects", ...effects.map((one) => `  ${effectLine(one)}`)];
}
