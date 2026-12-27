import type { Class } from "../../components/injection.js";
import type { WorkflowStartDeclaration } from "../../flow/decorators/declaration.js";
import type { RuntimeGraph, RuntimeNode } from "../../flow/runtime/graph-model.js";
import { defined } from "../defined.js";
import { TestEnvironment, type TestWithOptions } from "../environment.js";
import { FuzzRng, fuzzSeedOf } from "../fuzz/fuzz-rng.js";
import { pickingAgentsOf } from "../fuzz/answer-files.js";
import { fileReadersOf, filesFor, type FileReader } from "../fuzz/file-values.js";
import { isModelNode, patchFileModels, scriptedTurnOf } from "../fuzz/path-drivers.js";
import { untilTaken } from "../fuzz/refused-files.js";
import { startInputOf, type ValueOptions } from "../fuzz/shape-values.js";
import type { ScriptedTurn } from "../turns.js";
import { CrashRecoveryViolationError } from "./chaos-errors.js";
import { chaosSummaryOf, chaosViolationOf, type ChaosSummary } from "./chaos-summary.js";
import type { CrashRecoveryContext } from "./chaos-types.js";
import { scenarioOrder } from "./scenario-path.js";
import { verifyRecovery } from "./verify-crash-recovery.js";

/**
 * `verifyCrashRecovery` on a workflow nobody wrote a scenario for (#1625: `agboss test <workflow> --chaos`): each of its
 * starts is run on a generated input, its agents and model routers answered with generated values, its actions and code
 * routers with their own code — what holds the `Idempotency` seams. Everything generated is a function of the seed and
 * the node, so the instance that takes the tree over meets the values of the clean run. Files are ones the agents that
 * read them take (#1871).
 */

/** One start's verification. */
export interface WorkflowRecoveryRun extends ChaosSummary {
  readonly workflow: string;
  readonly start: string;
  /** What the input and the answers were generated from: the same seed gives the same run. */
  readonly seed: number;
}

/** What a run's values are generated from. */
interface Values {
  readonly seed: number;
  /** The nominal value of each DTO, and the files it holds. */
  readonly dto: ValueOptions;
  /** The agents whose answer names a file by its number. */
  readonly picking: ReadonlySet<string>;
}

const rngOf = (graph: RuntimeGraph, nodeId: string, seed: number): FuzzRng =>
  new FuzzRng(seed).fork(`chaos:${graph.workflow}:${nodeId}`);

/** A model node's answer, made anew and equal at every call. */
function answerOf(
  graph: RuntimeGraph,
  node: RuntimeNode,
  { seed, dto, picking }: Values,
  request: unknown,
): ScriptedTurn {
  const rng = rngOf(graph, node.id, seed);
  const orderFor = (nodeId: string) => scenarioOrder(graph.analysis.graph.edges, nodeId, rng);
  return scriptedTurnOf(node, { orderFor, rng, dto, graphs: [graph], picking }, request);
}

/** Scripts every agent and model router the run can reach. */
function scriptModels(
  { mockModel }: CrashRecoveryContext,
  graphs: readonly RuntimeGraph[],
  values: Values,
): void {
  for (const graph of graphs)
    for (const node of graph.nodes.values())
      if (isModelNode(node))
        mockModel(node.component).respondWith((request) => answerOf(graph, node, values, request));
}

/** What of `testWith`'s options the runs take. */
export type RecoveryTestOptions = Pick<TestWithOptions, "profile" | "services">;

/** What the starts of one workflow are verified with. */
interface Verifying {
  readonly application: Class;
  readonly graph: RuntimeGraph;
  readonly graphs: readonly RuntimeGraph[];
  readonly readers: readonly FileReader[];
  readonly picking: ReadonlySet<string>;
  readonly seed: number;
  readonly test: RecoveryTestOptions;
}

/** What verifying a start came to: its run, or the error the run itself failed with. */
type StartOutcome = { readonly run: WorkflowRecoveryRun } | { readonly error: unknown };

/** Verifies one start, with files that suit `agents`; a violation is in its run's summary. */
async function verifyWithFiles(
  { application, graph, graphs, readers, picking, seed, test }: Verifying,
  startId: string,
  agents: readonly string[],
): Promise<StartOutcome> {
  const node = defined(graph.nodes.get(startId));
  const { input } = (node.declaration as WorkflowStartDeclaration).options;
  const place = { workflow: graph.workflow, start: startId, seed };
  const dto = { seed, cursor: 0, files: filesFor(readers, { agents, turn: 0 }) };
  try {
    const report = await verifyRecovery(application, {
      testOptions: { ...test, only: [graph.type] },
      // a start that reaches no seam is fine while another one does: the workflow is judged below
      allowZeroSeams: true,
      setup: (context) => {
        scriptModels(context, graphs, { seed, dto, picking });
      },
      onCreate: patchFileModels,
      execute: ({ app }) =>
        app.execute(
          node.component as never,
          startInputOf(input, rngOf(graph, startId, seed), dto) as never,
        ),
    });
    return { run: { ...place, ...chaosSummaryOf(report, [graph.workflow]) } };
  } catch (error) {
    if (error instanceof CrashRecoveryViolationError)
      return { run: { ...place, ...chaosViolationOf(error, [graph.workflow]) } };
    return { error };
  }
}

/** Verifies one start; what the run itself failed with is thrown as it is, a file no choice suits all its agents included. */
async function verifyStart(verifying: Verifying, startId: string): Promise<WorkflowRecoveryRun> {
  const outcome = await untilTaken(
    (agents) => verifyWithFiles(verifying, startId, agents),
    (ended) => ("error" in ended ? ended.error : undefined),
  );
  if ("error" in outcome) throw outcome.error;
  return outcome.run;
}

/** Nothing was verified: no start reached a seam, and none has another violation that says why. */
const isUnverified = (runs: readonly WorkflowRecoveryRun[]): boolean =>
  runs.every((run) => run.seams === 0);

/**
 * Every start of `workflow` verified, in order. When none reaches a seam nothing was verified: a workflow that has one
 * (`hasSeams`: a component of it injects `Idempotency`) fails closed, and one that has none has nothing to verify.
 */
export async function verifyWorkflowRecovery(
  application: Class,
  workflow: Class,
  givenSeed?: number,
  test: RecoveryTestOptions = {},
  hasSeams = true,
): Promise<readonly WorkflowRecoveryRun[]> {
  const seed = fuzzSeedOf(givenSeed);
  const environment = await TestEnvironment.of(application, { ...test, only: [workflow] });
  const graphs = environment.assembled.workflows.map((one) => one.graph);
  const graph = defined(graphs.find((one) => one.type === workflow));
  const runs: WorkflowRecoveryRun[] = [];
  const readers = fileReadersOf(environment.assembled.workflows);
  const picking = pickingAgentsOf(environment.assembled.workflows);
  const verifying = { application, graph, graphs, readers, picking, seed, test };
  for (const start of graph.starts) runs.push(await verifyStart(verifying, start));
  if (!hasSeams || !isUnverified(runs)) return runs;
  const none = new CrashRecoveryViolationError({
    code: "chaos.no-idempotency-seams",
    detail: `no start of ${graph.workflow} reached an Idempotency seam with seed ${String(seed)}: nothing was verified, though a component of it injects Idempotency — take another path with --seed, or script the path that does in a test with verifyCrashRecovery`,
  });
  // Stryker disable next-line ArrayDeclaration: equivalent: workflows is destructured away and unused
  const { violations } = chaosViolationOf(none, [graph.workflow]);
  return runs.map(({ start, workflows }, at) => ({
    ...{ workflow: graph.workflow, start, seed, workflows, seams: 0, scenarios: 0 },
    violations: at === 0 ? violations : [],
  }));
}
