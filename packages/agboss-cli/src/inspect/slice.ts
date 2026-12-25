import { describedDataOf, type AssembledWorkflow } from "@agboss/core/internal";
import type { ComponentCoverage } from "../analysis/test-coverage.js";
import type { ComponentTarget } from "../targets/component-targets.js";
import { cassetteLinksOf, evalLinksOf, workflowCassetteLinksOf } from "./eval-links.js";
import { incomingScopeOf } from "./scope.js";
import type {
  InspectComponentSlice,
  InspectEdge,
  InspectPlacement,
  InspectWorkflowSlice,
} from "./types.js";

/** The compact slice of one component or workflow (#1625): read from the assembled application, no model call. */

type Data = ReturnType<typeof describedDataOf>;
type DescribedWorkflow = Data["workflows"][number];
type Node = DescribedWorkflow["nodes"][number];

/** The bounds a node resolves to, as far as it has them; only the ones it sets. */
function boundsOf(node: Node): Readonly<Record<string, unknown>> {
  const agent = (node.agent ?? {}) as Readonly<Record<string, unknown>>;
  const action = (node.action ?? {}) as Readonly<Record<string, unknown>>;
  const picked: Record<string, unknown> = {};
  for (const key of ["maxTokens", "maxModelCalls", "maxToolCalls"])
    if (agent[key] !== undefined) picked[key] = agent[key];
  if (node.maxVisits !== undefined) picked.maxVisits = node.maxVisits;
  for (const key of ["compensateWith", "committedBy"])
    if (action[key] !== undefined) picked[key] = action[key];
  return picked;
}

const edgeOf = (edge: DescribedWorkflow["edges"][number]): InspectEdge => ({
  from: edge.from,
  to: edge.to,
  kind: edge.kind,
  writes: edge.writes.map((write) => write.value),
});

/** Where `name` sits in each workflow that has it. */
function placementsOf(
  data: Data,
  assembled: readonly AssembledWorkflow[],
  name: string,
  only: string | undefined,
): readonly InspectPlacement[] {
  return data.workflows.flatMap((workflow, index): InspectPlacement[] => {
    const real = assembled[index];
    if (real === undefined || (only !== undefined && workflow.name !== only)) return [];
    const isNode = workflow.nodes.some((node) => node.name === name);
    const isTool = workflow.tools.some((tool) => tool.name === name);
    if (!isNode && !isTool) return [];
    const usedBy = workflow.agents
      .filter((agent) => agent.tools.includes(name))
      .map((agent) => agent.name);
    const onError = workflow.onError.find((one) => one.at === name);
    return [
      {
        workflow: workflow.name,
        incomingEdges: workflow.edges.filter((edge) => edge.to === name).map(edgeOf),
        outgoingEdges: workflow.edges.filter((edge) => edge.from === name).map(edgeOf),
        ...(onError === undefined ? {} : { onError }),
        incomingScope: incomingScopeOf(real, name),
        writesScope: [
          ...new Set(
            workflow.edges
              .filter((edge) => edge.from === name)
              .flatMap((edge) => edge.writes.map((write) => write.value)),
          ),
        ].sort(),
        ...(isTool ? { usedBy } : {}),
      },
    ];
  });
}

export interface SliceInputs {
  readonly root: string;
  readonly data: Data;
  readonly assembled: readonly AssembledWorkflow[];
  readonly coverage: readonly ComponentCoverage[];
}

const testsOf = (inputs: SliceInputs, target: ComponentTarget): InspectComponentSlice["tests"] => {
  const row = inputs.coverage.find(
    (one) => one.file === target.file && one.className === target.className,
  );
  return { status: row?.status ?? "unknown", files: row?.tests ?? [] };
};

interface Hashes {
  readonly promptHash?: string;
  readonly schemaHash?: string;
}

/** The hashes a node (or a tool's schema) records, only the ones it has. */
const hashesOf = (source: Hashes): Hashes => ({
  ...(source.promptHash === undefined ? {} : { promptHash: source.promptHash }),
  ...(source.schemaHash === undefined ? {} : { schemaHash: source.schemaHash }),
});

/** What a node reads and writes, or what a tool's schemas say; nothing when neither says. */
function ioOf(
  node: Node | undefined,
  schema: DescribedWorkflow["schemas"]["tools"][string] | undefined,
): { readonly input: unknown; readonly output: unknown } | undefined {
  if (node?.input !== undefined || node?.output !== undefined)
    return { input: node.input, output: node.output };
  return schema === undefined ? undefined : { input: schema.input, output: schema.output };
}

const lineOf = (target: ComponentTarget): number =>
  target.declaration.getSourceFile().getLineAndCharacterOfPosition(target.declaration.getStart())
    .line + 1;

/** The first workflow that has a node or a tool of this name. */
const firstWorkflowWith = (data: Data, name: string): DescribedWorkflow | undefined =>
  data.workflows.find(
    (workflow) =>
      workflow.nodes.some((node) => node.name === name) ||
      workflow.tools.some((tool) => tool.name === name),
  );

/** The slice of a component; `undefined` when no workflow of the application has a node or a tool of this name. */
export function componentSliceOf(
  inputs: SliceInputs,
  target: ComponentTarget,
  only: string | undefined,
): InspectComponentSlice | undefined {
  const { data, assembled, root } = inputs;
  const placements = placementsOf(data, assembled, target.name, only);
  const firstIn = firstWorkflowWith(data, target.name);
  if (placements.length === 0 || firstIn === undefined) return undefined;
  const node = firstIn.nodes.find((one) => one.name === target.name);
  const schema = firstIn.schemas.tools[target.name];
  const effect = firstIn.effects.find((one) => one.name === target.name);
  const io = ioOf(node, schema);
  return {
    kind: "component",
    name: target.name,
    className: target.className,
    componentKind: node?.kind ?? target.decorator.toLowerCase(),
    file: target.file,
    line: lineOf(target),
    placements,
    hashes: hashesOf(node ?? schema ?? {}),
    ...(io === undefined ? {} : { io }),
    ...(effect === undefined ? {} : { effect }),
    bounds: node === undefined ? {} : boundsOf(node),
    tests: testsOf(inputs, target),
    evals: evalLinksOf(root, [target.name, target.className]),
    cassettes: cassetteLinksOf(root, assembled, target.name),
  };
}

/** The slice of a workflow, with no node's prompt body and no JSON Schema. */
export function workflowSliceOf(
  inputs: SliceInputs,
  target: ComponentTarget,
): InspectWorkflowSlice | undefined {
  const { data, assembled, root } = inputs;
  const workflow = data.workflows.find((one) => one.name === target.name);
  if (workflow === undefined) return undefined;
  const { line } = target.declaration
    .getSourceFile()
    .getLineAndCharacterOfPosition(target.declaration.getStart());
  return {
    kind: "workflow",
    name: workflow.name,
    className: target.className,
    file: target.file,
    line: line + 1,
    flow: workflow.flow,
    starts: workflow.starts,
    finishes: workflow.finishes,
    nodes: workflow.nodes.map((node) => ({
      name: node.name,
      kind: node.kind,
      ...(node.input === undefined ? {} : { input: node.input }),
      ...(node.output === undefined ? {} : { output: node.output }),
      ...(workflow.effects.find((one) => one.name === node.name)?.kind === undefined
        ? {}
        : { effect: workflow.effects.find((one) => one.name === node.name)?.kind }),
    })),
    limits: workflow.limits,
    tests: testsOf(inputs, target),
    evals: evalLinksOf(root, [workflow.name, target.className]),
    cassettes: workflowCassetteLinksOf(
      root,
      assembled,
      workflow.nodes.map((node) => node.name),
    ),
  };
}
