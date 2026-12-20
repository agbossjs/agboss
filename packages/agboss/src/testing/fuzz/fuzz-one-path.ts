import { ExecutionStatus, type ExecutionOutput } from "../../app/types.js";
import type { RuntimeGraph } from "../../flow/runtime/graph-model.js";
import { FuzzRng } from "./fuzz-rng.js";
import type { ExploredFuzzPath, GraphFuzzViolation } from "./fuzz-types.js";
import { traversedEdgesOf, undoViolations, type PathPlace } from "./path-checks.js";
import { PathDirector } from "./path-director.js";
import { runPath, type PathRunOutcome, type PathRunSetup } from "./path-run.js";

/** One path of a workflow (#1623): run, its edges read, its invariants checked. */

/** What a workflow's paths share. */
export interface WorkflowFuzzSetup extends Omit<
  PathRunSetup,
  "graph" | "start" | "rng" | "orderFor"
> {
  readonly graph: RuntimeGraph;
  readonly seed: number;
  readonly maxLoopVisits: number;
}

/** One explored path and what it violated. */
export interface FuzzedPath {
  readonly path: ExploredFuzzPath;
  readonly violations: readonly GraphFuzzViolation[];
}

const codeOf = (error: unknown): string =>
  typeof error === "object" &&
  error !== null &&
  typeof (error as { code?: unknown }).code === "string"
    ? (error as { code: string }).code
    : error instanceof Error
      ? error.name
      : "unknown";

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Runs path `pathIndex` of the workflow, steering towards edges `covered` does not hold yet. */
export async function fuzzOnePath(
  setup: WorkflowFuzzSetup,
  pathIndex: number,
  covered: ReadonlySet<string>,
): Promise<FuzzedPath> {
  const { graph, seed } = setup;
  const start = graph.starts[pathIndex % graph.starts.length] ?? "";
  const rng = new FuzzRng(seed).fork(`${graph.workflow}:${String(pathIndex)}`);
  const director = new PathDirector(graph, covered, rng.fork("orders"), setup.maxLoopVisits);
  const outcome = await runPath({
    ...setup,
    start,
    rng: rng.fork("values"),
    dto: { ...setup.dto, cursor: pathIndex },
    orderFor: (nodeId) => director.orderFor(nodeId),
  });
  const place: PathPlace = { workflow: graph.workflow, pathIndex, seed };
  const { output, error } = outcome;
  const path =
    output === undefined
      ? failedPathOf(place, start, director, outcome)
      : endedPathOf(place, start, director, outcome, output);
  const failure: GraphFuzzViolation[] =
    output === undefined
      ? [
          {
            ...place,
            code: "fuzz.unexpected-runtime-error",
            message: `[${codeOf(error)}] ${messageOf(error)}`,
          },
        ]
      : [];
  const isUnfinished = output === undefined || output.status === ExecutionStatus.Cancelled;
  return { path, violations: [...failure, ...undoViolations(outcome.ledger, isUnfinished, place)] };
}

/** What every explored path reports: where, its seed and its undos. */
function basePathOf(place: PathPlace, start: string, outcome: PathRunOutcome) {
  return {
    workflow: place.workflow,
    start,
    pathIndex: place.pathIndex,
    seed: place.seed,
    compensations: outcome.ledger.undos.map(({ action, compensator, reason, sequence }) => ({
      action,
      compensator,
      reason,
      sequence,
    })),
  };
}

/** A path whose run ended: the path it reported and the edges read from it. */
function endedPathOf(
  place: PathPlace,
  start: string,
  director: PathDirector,
  outcome: PathRunOutcome,
  output: ExecutionOutput,
): ExploredFuzzPath {
  return {
    ...basePathOf(place, start, outcome),
    visitedNodes: output.path,
    traversedEdges: traversedEdgesOf(director.graph, output.path, director.chosen),
    status: output.status,
    ...(output.finish === undefined ? {} : { finish: output.finish.name }),
  };
}

/** A path whose run rejected: the nodes the fuzzer drove, the error's code, no edge counted. */
function failedPathOf(
  place: PathPlace,
  start: string,
  director: PathDirector,
  outcome: PathRunOutcome,
): ExploredFuzzPath {
  return {
    ...basePathOf(place, start, outcome),
    visitedNodes: [start, ...director.chosen.map((choice) => choice.node)],
    traversedEdges: [],
    status: "failed",
    errorCode: codeOf(outcome.error),
  };
}
