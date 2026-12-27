import { componentOf } from "../components/metadata.js";
import { fieldsOf, isDtoClass } from "../dto/metadata.js";
import { ComponentKind } from "../flow/runtime/records.js";
import type { RuntimeNode } from "../flow/runtime/graph-model.js";
import type { GraphDeps } from "../graph/deps.js";
import type {
  ExecutionGraphProof,
  ExecutionNodeProof,
} from "../infrastructure/execution-history-types.js";
import { versionOf } from "../turns/index.js";
import { elementFingerprintsOf } from "./fingerprints.js";
import { configSnapshot } from "./versions.js";

/**
 * What each node of a workflow is, as two digests (#1621): its declaration with the texts and policies its models read, and the
 * ways out of it. A record keeps them, so a live fork can tell a workflow that changed behind its step from one that changed
 * before it: `configHash` says only that something did. The code of a component is in neither.
 */

/** A value as plain data: a class by its name (a DTO with its fields, a tool with its options), any other instance by its own fields. */
// Stryker disable next-line ArrayDeclaration: equivalent — above.includes(value) only runs after isComposite(value) rejects primitives, so a string never matches
function plainOf(value: unknown, above: readonly unknown[] = []): unknown {
  if (isWritten(value)) return String(value);
  if (!isComposite(value)) return value;
  // a recursive DTO, an edge that names its launch
  if (above.includes(value)) return "…";
  const inner = (one: unknown): unknown => plainOf(one, [...above, value]);
  if (typeof value === "function") return { name: value.name, ...partsOf(value, inner) };
  return plainObjectOf(value, inner);
}

/** Whether JSON would lose the value: it is written as its text. */
const isWritten = (value: unknown): boolean =>
  value instanceof RegExp ||
  ["bigint", "symbol"].includes(typeof value) ||
  (typeof value === "number" && !Number.isFinite(value));

const isComposite = (value: unknown): value is object =>
  typeof value === "function" || (typeof value === "object" && value !== null);

function plainObjectOf(value: object, inner: (one: unknown) => unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  // no gap in a list: JSON has none
  if (value instanceof Map || value instanceof Set || Array.isArray(value))
    return Array.from<unknown, unknown>(value, (one) => inner(one) ?? null);
  return Object.fromEntries(Object.entries(value).map(([key, one]) => [key, inner(one)]));
}

/** What a class says of itself that a reader of its name alone would miss. */
function partsOf(value: object, inner: (one: unknown) => unknown): object {
  if (isDtoClass(value)) return { fields: fieldsOf(value).map(inner) };
  const component = typeof value === "function" ? componentOf(value) : undefined;
  return component?.kind === "tool" ? { tool: inner(component.meta) } : {};
}

const digestOf = (value: unknown): string => versionOf(plainOf(value));

function nodeProofOf(
  deps: GraphDeps<string>,
  node: RuntimeNode,
  read: Readonly<Record<string, unknown>>,
): ExecutionNodeProof {
  const { id, kind, component, declaration, exits } = node;
  const child =
    kind === ComponentKind.Workflow && component !== deps.graph.type
      ? deps.childDepsOf?.(component)
      : undefined;
  const agents: Readonly<Record<string, unknown>> = deps.config.agents;
  const prompts: Readonly<Record<string, unknown>> = deps.prompts;
  return {
    component: digestOf({
      ...{ kind, component, options: declaration.options, read: read[id] },
      ...{ agent: agents[id], prompt: prompts[id] },
      router: deps.routers.find((router) => router.name === id),
      guardrails: [
        deps.guardrails?.inputOf(id).map((one) => one.guardrail),
        deps.guardrails?.outputOf(id).map((one) => one.guardrail),
      ],
      child: child && configSnapshot(child),
    }),
    exits: digestOf(exits),
  };
}

const proofs = new WeakMap<object, ExecutionGraphProof>();

/** The digests of every node of the workflow `deps` run, by node id: made once. */
export function graphProofOf(deps: GraphDeps<string>): ExecutionGraphProof {
  const made = proofs.get(deps);
  if (made !== undefined) return made;
  const read = elementFingerprintsOf(deps);
  const proof = Object.fromEntries(
    [...deps.graph.nodes.values()].map((node) => [node.id, nodeProofOf(deps, node, read)]),
  );
  proofs.set(deps, proof);
  return proof;
}
