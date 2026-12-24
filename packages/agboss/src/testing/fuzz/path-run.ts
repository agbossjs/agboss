import type { ExecutionOutput } from "../../app/types.js";
import type { Class, ServiceEntry } from "../../components/injection.js";
import type { ProfileSelection } from "../../config/profile-names.js";
import type { TenantValues } from "../../flow/context/context-values.js";
import type { RuntimeGraph, RuntimeNode } from "../../flow/runtime/graph-model.js";
import type { WorkflowStartDeclaration } from "../../flow/decorators/declaration.js";
import { TestEnvironment } from "../environment.js";
import { withTestNetwork } from "../network-guard.js";
import { createTestApp } from "../test-app.js";
import {
  fileChoicesOf,
  fileReadersOf,
  filesFor,
  REFUSED_FILENAME,
  type RefusedFile,
} from "./file-values.js";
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
  /** The files of the run are ones the agents that read them refuse, by this limit. */
  readonly refusedFile?: RefusedFile | undefined;
  /** Which files the run gets, of the `fileChoices` there are. */
  readonly fileChoice: number;
}

/** How the path ended: its output, or what `execute` rejected with; and what the ledger saw. */
export interface PathRunOutcome {
  readonly output?: ExecutionOutput;
  readonly error?: unknown;
  /** The agents whose model was called with a file it was to refuse, by name. */
  readonly readRefused: readonly string[];
  /** How many sets of files there are to try: more than one when agents that read one DTO share no type. */
  readonly fileChoices: number;
  readonly ledger: UndoLedger;
}

/** The graphs of the environment: the fuzzed one first, then the children it launches. */
function graphsOf(environment: TestEnvironment, graph: RuntimeGraph): readonly RuntimeGraph[] {
  // the fuzzed graph again among the environment's own: a node is found in the first that has it
  return [graph, ...environment.assembled.workflows.map((workflow) => workflow.graph)];
}

/** Scripts every agent and model router of the environment by the path's orders; `onRequest` sees each model call. */
function scriptModels(
  environment: TestEnvironment,
  driving: Driving,
  onRequest: (node: RuntimeNode, request: unknown) => void,
): void {
  for (const graph of driving.graphs)
    for (const node of graph.nodes.values()) {
      if (!isModelNode(node)) continue;
      environment.mockModel(node.component).respondWith((request) => {
        onRequest(node, request);
        return scriptedTurnOf(node, driving);
      });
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
  const readers = fileReadersOf(environment.assembled.workflows);
  const dto = { ...setup.dto, files: filesFor(readers, setup.refusedFile, setup.fileChoice) };
  const driving: Driving = { orderFor: setup.orderFor, rng: setup.rng, dto, graphs };
  holder.driving = driving;
  const readRefused: string[] = [];
  const seen = { readRefused, ledger, fileChoices: fileChoicesOf(readers) };
  scriptModels(environment, driving, (node, request) => {
    const isReader = readers.some((reader) => reader.node.id === node.id);
    if (isReader && JSON.stringify(request).includes(REFUSED_FILENAME)) readRefused.push(node.id);
  });
  const { start, input } = startCallOf({ ...setup, dto });
  try {
    const app = createTestApp(environment);
    const output = await withTestNetwork(environment.networkPolicy, () =>
      app.execute(start as never, input as never),
    );
    return { output, ...seen };
  } catch (error) {
    return { error, ...seen };
  } finally {
    await environment.close();
  }
}
