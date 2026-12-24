import type { ExecutionOutput } from "../../app/types.js";
import type { Class, ServiceEntry } from "../../components/injection.js";
import type { ProfileSelection } from "../../config/profile-names.js";
import type { TenantValues } from "../../flow/context/context-values.js";
import type { RuntimeGraph } from "../../flow/runtime/graph-model.js";
import type { WorkflowStartDeclaration } from "../../flow/decorators/declaration.js";
import { TestEnvironment } from "../environment.js";
import { withTestNetwork } from "../network-guard.js";
import { createTestApp } from "../test-app.js";
import type { FuzzRng } from "./fuzz-rng.js";
import { isModelNode, patchInstance, scriptedTurnOf, type Driving } from "./path-drivers.js";
import type { NodeOrder } from "./path-director.js";
import { startInputOf, type ValueOptions } from "./shape-values.js";
import { UndoLedger } from "./undo-ledger.js";
import { defined } from "../defined.js";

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
  readonly profile?: ProfileSelection | undefined;
}

/** How the path ended: its output, or what `execute` rejected with; and what the ledger saw. */
export interface PathRunOutcome {
  readonly output?: ExecutionOutput;
  readonly error?: unknown;
  readonly ledger: UndoLedger;
}

/** The graphs of the environment: the fuzzed one first, then the children it launches. */
function graphsOf(environment: TestEnvironment, graph: RuntimeGraph): readonly RuntimeGraph[] {
  // the fuzzed graph again among the environment's own: a node is found in the first that has it
  return [graph, ...environment.assembled.workflows.map((workflow) => workflow.graph)];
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
  // the start is one of the graph's own
  const node = defined(setup.graph.nodes.get(setup.start));
  const { input } = (node.declaration as WorkflowStartDeclaration).options;
  return { start: node.component, input: startInputOf(input, setup.rng, setup.dto) };
}

/** Runs one path; never throws what the run threw (that is the outcome's `error`). */
export async function runPath(setup: PathRunSetup): Promise<PathRunOutcome> {
  // the environment's containers are built only by the first app, once the driving is set below
  const holder = {} as { driving: Driving };
  const ledger = new UndoLedger(() => holder.driving.graphs);
  const environment = await TestEnvironment.of(
    setup.application,
    {
      only: [setup.graph.type],
      services: setup.services,
      tenant: setup.tenant,
      execution: setup.execution,
      profile: setup.profile,
    },
    {
      onCreate: (instance) => {
        patchInstance(instance, holder.driving, setup.real);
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
      app.execute(start as never, input as never),
    );
    return { output, ledger };
  } catch (error) {
    return { error, ledger };
  } finally {
    await environment.close();
  }
}
