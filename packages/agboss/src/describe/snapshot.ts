import { byName } from "../core/order.js";
import type { FlowNodeKind } from "../flow/ast.js";
import { describedHoldAskOf, type DescribedHoldAsk } from "./hold-ask.js";
import { ComponentKind } from "../flow/runtime/records.js";
import { resolveTools, type AssembledWorkflow, type WorkflowServices } from "../workflow.js";
import type { JsonSchema } from "../dto/schema.js";
import { dtoJsonSchemaOf, dtoSchemaHashOf } from "../flow/runtime/join-keys.js";
import { toolKeysOf } from "../flow/runtime/tool-keys.js";
import { configSnapshot, type ChildSnapshotSources } from "../run/versions.js";
import { modelComponentRecordsOf } from "../flow/runtime/model-component-keys.js";
import type { ComponentRecord } from "../flow/runtime/records.js";
import { versionOf } from "../turns/index.js";
import { effectsOfGraph, type EffectSnapshot } from "./effects.js";
import { defaultMaxResultSizeOf, type AnyTool } from "../tools/index.js";
import {
  edgesOf,
  errorHandlersOf,
  launchesOfGraph,
  type EdgeSnapshot,
  type ErrorHandlerSnapshot,
  type LaunchSnapshot,
} from "./snapshot-flow.js";
import { nodesOf, type NodeSnapshot } from "./snapshot-nodes.js";

/**
 * The declarative snapshot of one workflow (#268 S92 / S93): what `agboss describe --json` gives per
 * workflow so that traces and records join the static schema — its `configHash` (the one key, as in
 * `WorkflowRecord` and every execution event), its starts and finishes, nodes with their internals
 * and join keys, edges, the `.onError` table, launches, and the JSON Schema of every DTO on its paths
 * and every tool's input and output, each with its `schemaHash`. Read from the assembly: no model
 * call, no project code but the tools' construction.
 */

/** One DTO's schema: its hash and its JSON Schema. */
export interface DtoSchemaSnapshot {
  readonly schemaHash: string;
  readonly jsonSchema: JsonSchema;
}

/** One tool's schemas: the hash of both and each JSON Schema. */
export interface ToolSchemaSnapshot {
  readonly promptHash: string;
  readonly schemaHash: string;
  /** What a model reads of one of its results at most, in bytes: its own, else the workflow's (#336). */
  readonly maxResultSize: number;
  readonly input: JsonSchema;
  readonly output: JsonSchema;
}

/** The schemas of a workflow, by DTO class and by tool name. */
export interface SchemasSnapshot {
  readonly dtos: Readonly<Record<string, DtoSchemaSnapshot>>;
  readonly tools: Readonly<Record<string, ToolSchemaSnapshot>>;
}

/** One workflow's declarative snapshot. */
export interface WorkflowSnapshot {
  readonly configHash: string;
  readonly starts: readonly string[];
  readonly finishes: readonly string[];
  readonly nodes: readonly NodeSnapshot[];
  readonly edges: readonly EdgeSnapshot[];
  readonly onError: readonly ErrorHandlerSnapshot[];
  readonly launches: readonly LaunchSnapshot[];
  /**
   * The components that call a model but are no node (#395 PR 5b) — model judges, guardrails,
   * arbiters, compactions, reply interpreters, model PII detection — each with its join keys.
   */
  readonly modelComponents: readonly ComponentRecord[];
  readonly schemas: SchemasSnapshot;
  /** What a repeat of each tool and action does (#1459): `read-only`, `idempotent` or `at-least-once` with its reason. */
  readonly effects: readonly EffectSnapshot[];
  /** `holdPolicy["required-input-missing"].ask` as it resolves for this workflow (#1571): on or off, and how. */
  readonly holdAsk: DescribedHoldAsk;
}

const toolSchemaOf = (tool: AnyTool, maxResultSize: number): ToolSchemaSnapshot => {
  const { record, input, output } = toolKeysOf(tool);
  return {
    promptHash: record.promptHash ?? "",
    schemaHash: record.schemaHash ?? "",
    maxResultSize: tool.maxResultSize ?? maxResultSize,
    input,
    output,
  };
};

function schemasOf(bundle: AssembledWorkflow, tools: readonly AnyTool[]): SchemasSnapshot {
  const dtos = [...bundle.graph.dtos.entries()]
    .sort(([left], [right]) => byName(left, right))
    .map(([name, dto]): [string, DtoSchemaSnapshot] => [
      name,
      { schemaHash: dtoSchemaHashOf(dto), jsonSchema: dtoJsonSchemaOf(dto) },
    ]);
  const bound = defaultMaxResultSizeOf(bundle.config.defaults.tools?.maxResultSize);
  const byTool = tools.map((tool): [string, ToolSchemaSnapshot] => [
    tool.name,
    toolSchemaOf(tool, bound),
  ]);
  return { dtos: Object.fromEntries(dtos), tools: Object.fromEntries(byTool) };
}

const namesOfKind = (bundle: AssembledWorkflow, kind: FlowNodeKind): readonly string[] =>
  [...bundle.graph.nodes.values()].filter((node) => node.kind === kind).map((node) => node.id);

/**
 * The snapshot of one assembled workflow, its tools built with `services`; its `configHash` covers
 * the children `children` finds (#336: the application's workflows, `childSourcesIn`).
 */
export function workflowSnapshotOf(
  bundle: AssembledWorkflow,
  services: WorkflowServices,
  children?: ChildSnapshotSources,
): WorkflowSnapshot {
  return {
    configHash: versionOf(configSnapshot(bundle, children)),
    starts: namesOfKind(bundle, ComponentKind.WorkflowStart),
    finishes: namesOfKind(bundle, ComponentKind.WorkflowFinish),
    nodes: nodesOf(bundle),
    edges: edgesOf(bundle.graph),
    onError: errorHandlersOf(bundle.graph),
    launches: launchesOfGraph(bundle.graph, bundle.arbiters),
    modelComponents: modelComponentRecordsOf(bundle),
    schemas: schemasOf(bundle, resolveTools(bundle, services)),
    effects: effectsOfGraph(bundle.graph),
    holdAsk: describedHoldAskOf(bundle.askMissingInput),
  };
}
