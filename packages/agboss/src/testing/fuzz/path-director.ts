import { codeOfErrorClass } from "../../core/error-record.js";
import { EdgeKind, edgeKey, isStrictItems, type FlowEdge } from "../../flow/analyse/flow-graph.js";
import type { RuntimeGraph } from "../../flow/runtime/graph-model.js";
import type { FuzzRng } from "./fuzz-rng.js";

/**
 * The choices of one fuzzed path (#1623): at every node the fuzzer drives, which of its compiled ways
 * out the path takes — an edge no earlier path covered first, seeded among equals — and what that
 * asks of the node: a value of a `oneOf` branch's class, a route, an error of an `.onError`'s class,
 * a list past a `forEachItem`'s `maxItems`, a branch that fails its join.
 */

/** What a driven node is asked to do. */
export type NodeOrder =
  | { readonly kind: "give"; readonly variant?: string; readonly items?: number }
  | { readonly kind: "route"; readonly target: string }
  | { readonly kind: "throw"; readonly error: abstract new (...args: never[]) => unknown };

/** How many items a launch whose join fails gets (its last branch throws, two finished before it). */
const BRANCHES_OF_FAILED_JOIN = 3;

/** The code `LimitError.Items` is matched by. */
const ITEMS_LIMIT = "limit.items";

/** The edges a node's own result chooses among (a launch's are the join's). */
const DECIDING: ReadonlySet<EdgeKind> = new Set([
  EdgeKind.Next,
  EdgeKind.Case,
  EdgeKind.Route,
  EdgeKind.Error,
  EdgeKind.Join,
  EdgeKind.JoinError,
]);

/** One run's decisions over one workflow's graph, and the edges every path covered so far. */
export class PathDirector {
  /** Each driven visit: the node and the edge it was told to take. */
  readonly chosen: { readonly node: string; readonly edge: FlowEdge }[] = [];
  readonly #visits = new Map<string, number>();
  /**
   * A branch error a launcher's `JoinError` asked for: thrown by its last branch, so the join has
   * finished branches to undo, newest first.
   */
  #branchFailure: { readonly edge: FlowEdge; readonly at: number; seen: number } | undefined;

  constructor(
    readonly graph: RuntimeGraph,
    private readonly covered: ReadonlySet<string>,
    private readonly rng: FuzzRng,
    private readonly maxLoopVisits: number,
  ) {}

  /** The order for a visit of `nodeId`; `undefined` for a node this graph does not hold. */
  orderFor(nodeId: string): NodeOrder | undefined {
    if (!this.graph.nodes.has(nodeId)) return undefined;
    const visits = (this.#visits.get(nodeId) ?? 0) + 1;
    this.#visits.set(nodeId, visits);
    const failure = this.#branchFailure;
    if (failure !== undefined && this.graph.branchNodes.has(nodeId)) {
      failure.seen += 1;
      if (failure.seen >= failure.at && failure.edge.error !== undefined) {
        this.#branchFailure = undefined;
        return { kind: "throw", error: failure.edge.error };
      }
    }
    const edge = this.#pick(nodeId, visits);
    if (edge === undefined) return { kind: "give" };
    this.chosen.push({ node: nodeId, edge });
    return this.#orderOf(edge);
  }

  /** What taking `edge` asks of its node. */
  #orderOf(edge: FlowEdge): NodeOrder {
    switch (edge.kind) {
      case EdgeKind.Route:
        return { kind: "route", target: edge.to };
      case EdgeKind.Case:
        return { kind: "give", ...(edge.caseKey === undefined ? {} : { variant: edge.caseKey }) };
      case EdgeKind.Error:
        return edge.error === undefined ? { kind: "give" } : { kind: "throw", error: edge.error };
      case EdgeKind.JoinError:
        return this.#joinFailure(edge);
      default:
        return { kind: "give" };
    }
  }

  /** A launch's failure: past its strict `maxItems`, or a branch that throws the handler's class. */
  #joinFailure(edge: FlowEdge): NodeOrder {
    const launch = edge.launch;
    const isItems = edge.error !== undefined && codeOfErrorClass(edge.error) === ITEMS_LIMIT;
    if (isItems && launch !== undefined && isStrictItems(launch))
      return { kind: "give", items: (launch.maxItems ?? 0) + 1 };
    const items = Math.min(BRANCHES_OF_FAILED_JOIN, launch?.maxItems ?? BRANCHES_OF_FAILED_JOIN);
    this.#branchFailure = { edge, at: items, seen: 0 };
    return { kind: "give", items };
  }

  /** The edge a visit takes: an uncovered one first, a way out of a loop past its visits, seeded. */
  #pick(nodeId: string, visits: number): FlowEdge | undefined {
    const ways = this.graph.analysis.graph.edges.filter(
      (edge) => edge.from === nodeId && DECIDING.has(edge.kind) && this.#isDrivable(edge),
    );
    if (ways.length === 0) return undefined;
    const fresh = visits > this.maxLoopVisits ? this.#leaving(ways) : ways;
    const pool = fresh.length === 0 ? ways : fresh;
    const uncovered = pool.filter((edge) => !this.covered.has(edgeKey(edge)));
    if (uncovered.length > 0) return this.rng.pick(uncovered);
    const towards = pool.filter((edge) => this.#leadsToUncovered(edge.to));
    return this.rng.pick(towards.length > 0 ? towards : pool);
  }

  /** Whether an edge no path took yet can be reached from `nodeId`. */
  #leadsToUncovered(nodeId: string): boolean {
    const edges = this.graph.analysis.graph.edges;
    const seen = new Set([nodeId]);
    const queue = [nodeId];
    for (let node = queue.shift(); node !== undefined; node = queue.shift())
      for (const edge of edges) {
        if (edge.from !== node) continue;
        if (!this.covered.has(edgeKey(edge))) return true;
        if (!seen.has(edge.to)) {
          seen.add(edge.to);
          queue.push(edge.to);
        }
      }
    return false;
  }

  /** The ways that lead to a node this path has not visited yet. */
  #leaving(ways: readonly FlowEdge[]): readonly FlowEdge[] {
    return ways.filter((edge) => !this.#visits.has(edge.to));
  }

  /** An error edge is driven only when its class can be thrown; a join error only with a branch or an items bound. */
  #isDrivable(edge: FlowEdge): boolean {
    if (edge.kind !== EdgeKind.Error && edge.kind !== EdgeKind.JoinError) return true;
    if (edge.error === undefined) return false;
    if (edge.kind === EdgeKind.Error) return true;
    const launch = edge.launch;
    if (launch === undefined) return false;
    return codeOfErrorClass(edge.error) === ITEMS_LIMIT ? isStrictItems(launch) : true;
  }
}
