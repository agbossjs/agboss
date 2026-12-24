import type { Class } from "../../components/injection.js";
import type { WorkflowStartDeclaration } from "../../flow/decorators/declaration.js";
import type { RuntimeGraph, RuntimeNode } from "../../flow/runtime/graph-model.js";
import { defined } from "../defined.js";
import { TestEnvironment, type TestWithOptions } from "../environment.js";
import { FuzzRng, fuzzSeedOf } from "../fuzz/fuzz-rng.js";
import { isModelNode, scriptedTurnOf } from "../fuzz/path-drivers.js";
import { startInputOf } from "../fuzz/shape-values.js";
import type { ScriptedTurn } from "../turns.js";
import { CrashRecoveryViolationError } from "./chaos-errors.js";
import { chaosSummaryOf, chaosViolationOf, type ChaosSummary } from "./chaos-summary.js";
import type { CrashRecoveryContext } from "./chaos-types.js";
import { scenarioOrder } from "./scenario-path.js";
import { verifyCrashRecovery } from "./verify-crash-recovery.js";

/**
 * `verifyCrashRecovery` on a workflow nobody wrote a scenario for (#1625: `agboss test <workflow> --chaos`): each of its
 * starts is run on a generated input, its agents and model routers answered with generated values, its actions and code
 * routers with their own code — what holds the `Idempotency` seams. Everything generated is a function of the seed and
 * the node, so the instance that takes the tree over meets the values of the clean run.
 */

/** One start's verification. */
export interface WorkflowRecoveryRun extends ChaosSummary {
  readonly workflow: string;
  readonly start: string;
  /** What the input and the answers were generated from: the same seed gives the same run. */
  readonly seed: number;
}

/** What every generated value starts from: the nominal value of each DTO. */
const valuesFrom = (seed: number) => ({ seed, cursor: 0 });

const rngOf = (graph: RuntimeGraph, nodeId: string, seed: number): FuzzRng =>
  new FuzzRng(seed).fork(`chaos:${graph.workflow}:${nodeId}`);

/** A model node's answer, made anew and equal at every call. */
function answerOf(graph: RuntimeGraph, node: RuntimeNode, seed: number): ScriptedTurn {
  const rng = rngOf(graph, node.id, seed);
  return scriptedTurnOf(node, {
    orderFor: (nodeId) => scenarioOrder(graph.analysis.graph.edges, nodeId, rng),
    rng,
    dto: valuesFrom(seed),
    graphs: [graph],
  });
}

/** Scripts every agent and model router the run can reach. */
function scriptModels(
  { mockModel }: CrashRecoveryContext,
  graphs: readonly RuntimeGraph[],
  seed: number,
): void {
  for (const graph of graphs)
    for (const node of graph.nodes.values())
      if (isModelNode(node))
        mockModel(node.component).respondWith(() => answerOf(graph, node, seed));
}

/** What of `testWith`'s options the runs take. */
export type RecoveryTestOptions = Pick<TestWithOptions, "profile" | "services">;

/** What the starts of one workflow are verified with. */
interface Verifying {
  readonly application: Class;
  readonly graph: RuntimeGraph;
  readonly graphs: readonly RuntimeGraph[];
  readonly seed: number;
  readonly test: RecoveryTestOptions;
}

/** Verifies one start; a violation is in its summary, anything else the run failed with is thrown as it is. */
async function verifyStart(
  { application, graph, graphs, seed, test }: Verifying,
  startId: string,
): Promise<WorkflowRecoveryRun> {
  const node = defined(graph.nodes.get(startId));
  const { input } = (node.declaration as WorkflowStartDeclaration).options;
  const place = { workflow: graph.workflow, start: startId, seed };
  try {
    const report = await verifyCrashRecovery(application, {
      testOptions: { ...test, only: [graph.type] },
      // a start that reaches no seam is fine while another one does: the workflow is judged below
      allowZeroSeams: true,
      setup: (context) => {
        scriptModels(context, graphs, seed);
      },
      execute: ({ app }) =>
        app.execute(
          node.component as never,
          startInputOf(input, rngOf(graph, startId, seed), valuesFrom(seed)) as never,
        ),
    });
    return { ...place, ...chaosSummaryOf(report, [graph.workflow]) };
  } catch (error) {
    if (error instanceof CrashRecoveryViolationError)
      return { ...place, ...chaosViolationOf(error, [graph.workflow]) };
    throw error;
  }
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
  const verifying = { application, graph, graphs, seed, test };
  for (const start of graph.starts) runs.push(await verifyStart(verifying, start));
  if (!hasSeams || !isUnverified(runs)) return runs;
  const none = new CrashRecoveryViolationError({
    code: "chaos.no-idempotency-seams",
    detail: `no start of ${graph.workflow} reached an Idempotency seam with seed ${String(seed)}: nothing was verified, though a component of it injects Idempotency — take another path with --seed, or script the path that does in a test with verifyCrashRecovery`,
  });
  const { violations } = chaosViolationOf(none, [graph.workflow]);
  return runs.map(({ start, workflows }, at) => ({
    ...{ workflow: graph.workflow, start, seed, workflows, seams: 0, scenarios: 0 },
    violations: at === 0 ? violations : [],
  }));
}
