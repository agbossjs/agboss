import type { ExecutionOutput } from "../../app/types.js";
import type { Class, ServiceEntry } from "../../components/injection.js";
import type { TenantValues } from "../../flow/context/context-values.js";
import type { RuntimeGraph } from "../../flow/runtime/graph-model.js";
import { ComponentKind } from "../../flow/runtime/records.js";
import { TestEnvironment } from "../environment.js";
import { withTestNetwork } from "../network-guard.js";
import { createTestApp } from "../test-app.js";
import type { FuzzRng } from "./fuzz-rng.js";
import { isModelNode, patchInstance, scriptedTurnOf, type Driving } from "./path-drivers.js";
import type { NodeOrder } from "./path-director.js";
import { startInputOf, type ValueOptions } from "./shape-values.js";
import { UndoLedger } from "./undo-ledger.js";

/**
 * One fuzzed path (#1623): a test environment of its own — in memory, the virtual clock, the network
 * blocked, the workflow and the children it launches only — whose nodes answer by the path's
 * orders, then one `app.execute` of the chosen start with a generated input.
 */

/** What a path needs besides its orders. */
export interface PathRunSetup {
  readonly application: Class;
  readonly graph: RuntimeGraph;
  readonly start: string;
  readonly rng: FuzzRng;
  readonly dto: ValueOptions;
  readonly orderFor: (nodeId: string) => NodeOrder | undefined;
  readonly real: ReadonlySet<Class>;
  readonly services?: readonly ServiceEntry[] | undefined;
  readonly tenant?: (TenantValues & Readonly<Record<string, unknown>>) | undefined;
  readonly execution?: Readonly<Record<string, unknown>> | undefined;
}

/** How the path ended: its output, or what `execute` rejected with; and what the ledger saw. */
export interface PathRunOutcome {
  readonly output?: ExecutionOutput;
  readonly error?: unknown;
  readonly ledger: UndoLedger;
}

/** The graphs of the environment: the fuzzed one first, then the children it launches. */
function graphsOf(environment: TestEnvironment, graph: RuntimeGraph): readonly RuntimeGraph[] {
  const others = environment.assembled.workflows
    .map((workflow) => workflow.graph)
    .filter((other) => other.workflow !== graph.workflow);
  return [graph, ...others];
}

/** Scripts every agent and model router of the environment by the path's orders. */
function scriptModels(environment: TestEnvironment, driving: Driving): void {
  for (const graph of driving.graphs)
    for (const node of graph.nodes.values()) {
      if (!isModelNode(node)) continue;
      environment.mockModel(node.component).respondWith(() => scriptedTurnOf(node, driving));
    }
}

/** The start's class and a generated input for it. */
function startCallOf(setup: PathRunSetup): { readonly start: Class; readonly input: unknown } {
  const node = setup.graph.nodes.get(setup.start);
  if (node?.declaration.kind !== ComponentKind.WorkflowStart)
    throw new TypeError(`${setup.start} is not a start of ${setup.graph.workflow}`);
  const input = startInputOf(node.declaration.options.input, setup.rng.fork("start"), setup.dto);
  return { start: node.component, input };
}

/** Runs one path; never throws what the run threw (that is the outcome's `error`). */
export async function runPath(setup: PathRunSetup): Promise<PathRunOutcome> {
  const holder: { driving?: Driving } = {};
  const ledger = new UndoLedger(() => holder.driving?.graphs ?? [setup.graph]);
  const environment = await TestEnvironment.of(
    setup.application,
    {
      only: [setup.graph.type],
      ...(setup.services === undefined ? {} : { services: setup.services }),
      ...(setup.tenant === undefined ? {} : { tenant: setup.tenant }),
      ...(setup.execution === undefined ? {} : { execution: setup.execution }),
    },
    {
      onCreate: (instance) => {
        if (holder.driving !== undefined) patchInstance(instance, holder.driving, setup.real);
      },
      observers: [ledger],
    },
  );
  const graphs = graphsOf(environment, setup.graph);
  const driving: Driving = { orderFor: setup.orderFor, rng: setup.rng, dto: setup.dto, graphs };
  holder.driving = driving;
  scriptModels(environment, driving);
  const { start, input } = startCallOf(setup);
  try {
    const app = createTestApp(environment);
    const output = await withTestNetwork(environment.networkPolicy, () =>
      app.execute(start as never, input as never, { includeRecord: true }),
    );
    return { output, ledger };
  } catch (error) {
    return { error, ledger };
  } finally {
    await environment.close();
  }
}
