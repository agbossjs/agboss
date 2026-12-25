import { byName } from "../core/order.js";
import type { AssembledApplication } from "../application/assemble.js";
import type { DescribedWorkflow } from "../describe/describe-data.js";

/** What a workflow's `describe` data says before its resume contract is added. */
export type WorkflowFacts = Omit<DescribedWorkflow, "resumeContracts">;
import { dtoJsonSchemaOf } from "../flow/runtime/join-keys.js";
import { actionDeclarationOf, undoOf } from "../flow/analyse/compensation.js";
import { slotOfField } from "../flow/analyse/scope.js";
import { ComponentKind } from "../flow/runtime/records.js";
import { childClassOf, type FlowNode } from "../flow/analyse/flow-graph.js";
import { childWorkflowOf } from "../flow/analyse/child-workflow.js";
import { answerToolsOf } from "../flow/runtime/answer-tools.js";
import type { AssembledWorkflow } from "../workflow.js";
import { elementFingerprintsOf, handedDownPiiOf } from "../run/fingerprints.js";
import { stableJson, versionOf } from "../turns/index.js";
import { edgeOf, readsOf, scopesAt } from "./resume-flow-facts.js";
import {
  SNAPSHOT_FORMAT_VERSION,
  type ResumeAgentLoop,
  type ResumeNode,
  type ResumeSnapshot,
  type ResumeUndo,
  type WorkflowResumeContract,
} from "./resume-snapshot.js";

/**
 * The resume contract of a workflow (#1465, ADR-0043), read from its assembly and its `describe` data — no run, no
 * key. Six channels: the path scope with its values, the open undo entries and the answer of a pause target (1); the
 * agent loop's call in flight and its answer by variant name (2); the contexts (3); open launches, by branch order
 * (4); routing, error handlers and the child's finish (5); PII policies and the ceilings (6).
 */

/** An agent's loop: each tool's input as a call in flight holds it, the answer tools, the model and tool ceilings. */
function agentLoopOf(node: FlowNode, described: WorkflowFacts): ResumeAgentLoop | undefined {
  const { declaration } = node;
  const snapshot = described.nodes.find((one) => one.name === node.name)?.agent;
  if (
    snapshot === undefined ||
    // Stryker disable next-line ConditionalExpression: equivalent: only an agent has an `agent` in the `describe` data
    declaration.kind !== ComponentKind.Agent
  )
    return undefined;
  const tools = Object.fromEntries(
    [...snapshot.tools].sort().flatMap((tool) => {
      const schema = described.schemas.tools[tool];
      return schema === undefined ? [] : [[tool, schema.input] as const];
    }),
  );
  return {
    tools,
    answerTools: answerToolsOf(declaration.options.output).tools.map((tool) => tool.name),
    maxModelCalls: snapshot.maxModelCalls,
    maxToolCalls: snapshot.maxToolCalls,
    ...(snapshot.loopPolicy === undefined ? {} : { loopPolicy: snapshot.loopPolicy }),
  };
}

function undoFor(node: FlowNode): ResumeUndo | undefined {
  const undone = undoOf(node.component);
  if (undone === undefined) return undefined;
  const committer = actionDeclarationOf(undone.action.options.committedBy)?.options.name;
  return {
    compensator: undone.compensator.options.name,
    ...(committer === undefined ? {} : { committer }),
    reads: Object.values(undone.compensator.options.input ?? {})
      .map((shape) => slotOfField(shape).slot)
      .sort(),
  };
}

/** What a node of the resume contract says besides its reads and scopes: its answer, loop, undo, routes or child. */
function roleOf(node: FlowNode, described: WorkflowFacts): Partial<ResumeNode> {
  const { declaration } = node;
  const agent = agentLoopOf(node, described);
  const undo = undoFor(node);
  const routes = described.nodes.find((one) => one.name === node.name)?.router?.routes;
  const child =
    declaration.kind === ComponentKind.Workflow
      ? childOf(declaration.options.name, node)
      : undefined;
  return {
    ...(declaration.kind === ComponentKind.ExternalTask
      ? { answer: [declaration.options.output.name] }
      : {}),
    ...(agent === undefined ? {} : { agent }),
    ...(undo === undefined ? {} : { undo }),
    ...(routes === undefined ? {} : { routes: routes.map((route) => route.target).sort() }),
    ...(child === undefined ? {} : { child }),
  };
}

/** The child workflow a node launches, with the DTOs its finishes give. */
function childOf(name: string, node: FlowNode): NonNullable<ResumeNode["child"]> {
  // Stryker disable next-line OptionalChaining: equivalent: the class of a workflow node is a workflow, which `childWorkflowOf` always summarises
  const output = childWorkflowOf(childClassOf(node))?.output;
  return { workflow: name, outputs: answerToolsOf(output).tools.map((tool) => tool.dto.name) };
}

function nodeOf(
  bundle: AssembledWorkflow,
  node: FlowNode,
  described: WorkflowFacts,
  elements: ReturnType<typeof elementFingerprintsOf>,
): ResumeNode {
  const maxVisits = described.limits.maxVisits[node.name];
  const piiOf = elements[node.name]?.piiPolicies;
  return {
    kind: node.kind,
    reads: readsOf(bundle, node.name),
    ...scopesAt(bundle, node.name),
    ...(maxVisits === undefined ? {} : { maxVisits }),
    ...(piiOf === undefined ? {} : { piiFingerprint: versionOf(piiOf) }),
    ...(bundle.askMissingInput?.enabled === true ? { askMissingInput: true as const } : {}),
    ...roleOf(node, described),
  };
}

/** The workflow's resume contract: the six channels of ADR-0043. */
export function resumeContractOf(
  bundle: AssembledWorkflow,
  described: WorkflowFacts,
  assembled: Pick<AssembledApplication, "tenantContext" | "executionContext">,
): WorkflowResumeContract {
  const { graph } = bundle.graph.analysis;
  const elements = elementFingerprintsOf(bundle);
  const edges = graph.edges
    .map(edgeOf)
    .sort((left, right) => byName(versionOf(left), versionOf(right)));
  const schemas = Object.fromEntries(
    Object.entries(described.schemas.dtos).map(([name, dto]) => [name, dto.jsonSchema]),
  );
  return {
    starts: [...graph.starts],
    nodes: Object.fromEntries(
      [...graph.nodes.values()].map((node) => [
        node.name,
        nodeOf(bundle, node, described, elements),
      ]),
    ),
    edges,
    schemas,
    launches: described.launches.map((launch) => ({
      launcher: launch.launcher,
      targets: launch.targets,
      isPerItem: launch.isPerItem,
      ...(launch.quorum === undefined ? {} : { quorum: stableJson(launch.quorum) }),
      ...(launch.arbitratedBy === undefined ? {} : { arbiter: launch.arbitratedBy.name }),
    })),
    errorHandlers: described.onError.map((handler) => ({ ...handler })),
    contexts: {
      tenant: dtoJsonSchemaOf(assembled.tenantContext),
      execution: dtoJsonSchemaOf(assembled.executionContext),
    },
    limits: {
      maxSteps: described.limits.maxSteps,
      ...(described.limits.maxDepth === undefined ? {} : { maxDepth: described.limits.maxDepth }),
    },
    piiHandedDown: versionOf(handedDownPiiOf(bundle.pii)),
    fileProcessors: {
      ...(bundle.ownFileRedactor === undefined ? {} : { redactor: bundle.ownFileRedactor.name }),
      ...(bundle.ownFileTranscriber === undefined
        ? {}
        : { transcriber: bundle.ownFileTranscriber.name }),
    },
  };
}

/** The resume snapshot of an application's build: each of its workflows' contract. */
export function resumeSnapshotOf(
  application: string,
  workflows: readonly { readonly name: string; readonly resumeContracts: WorkflowResumeContract }[],
): ResumeSnapshot {
  return {
    snapshotFormatVersion: SNAPSHOT_FORMAT_VERSION,
    application,
    workflows: Object.fromEntries(
      [...workflows]
        .sort((left, right) => byName(left.name, right.name))
        .map((workflow) => [workflow.name, workflow.resumeContracts]),
    ),
  };
}
