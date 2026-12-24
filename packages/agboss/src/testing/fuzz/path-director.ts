import { codeOfErrorClass } from "../../core/error-record.js";
import {
  EdgeKind,
  edgeKey,
  isStrictItems,
  type FlowEdge,
  type FlowLaunch,
} from "../../flow/analyse/flow-graph.js";
import type { RuntimeGraph } from "../../flow/runtime/graph-model.js";
import type { FuzzRng } from "./fuzz-rng.js";
import { defined } from "../defined.js";

/**
 * The choices of one fuzzed path (#1623): at every node the fuzzer drives, which of its compiled ways
 * out the path takes — an edge no earlier path covered first, seeded among equals — and what that
 * asks of the node: a value of a `oneOf` branch's class, a route, an error of an `.onError`'s class,
 * a list past a `forEachItem`'s `maxItems`, a branch that fails its join.
 */

/** What a driven node is asked to do. */
/** A value of the node's output: of the `variant` class, a list of `items`. */
export interface GiveOrder {
  readonly kind: "give";
  readonly variant?: string;
  readonly items?: number;
}

export type NodeOrder =
  | GiveOrder
  | { readonly kind: "route"; readonly target: string }
  | { readonly kind: "throw"; readonly error: abstract new (...args: never[]) => unknown };

/** The most items a launch whose join fails gets (its last branch throws, two finished before it). */
const BRANCHES_OF_FAILED_JOIN = 3;

/** How many branches of `launch` run when its join is to fail: a fixed launch has the ones it lists. */
function failingBranchesOf({ form, listed, maxItems, takeFirst }: FlowLaunch): number {
  const most = BRANCHES_OF_FAILED_JOIN;
  if (form === "in-parallel") return Math.min(most, listed.length);
  return Math.min(most, maxItems ?? most, takeFirst ?? most);
}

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

/** An error class an `.onError` names. */
type ErrorClass = abstract new (...args: never[]) => unknown;

/** The nodes an edge `covered` does not hold can be reached from (its own `from` included). */
function hotNodesOf(edges: readonly FlowEdge[], covered: ReadonlySet<string>): ReadonlySet<string> {
  const hot = new Set(edges.filter((edge) => !covered.has(edgeKey(edge))).map((edge) => edge.from));
  // as many passes as edges: any path back through the graph is at most that long
  edges.forEach(() => {
    for (const edge of edges) if (hot.has(edge.to)) hot.add(edge.from);
  });
  return hot;
}

/** Whether an edge of a node's own choice can be driven: an error's class is thrown, a launch's items bounded. */
function isDrivable(edge: FlowEdge): boolean {
  if (edge.kind !== EdgeKind.JoinError) return DECIDING.has(edge.kind);
  // a join's own error is a branch that throws it, or a strict per-item bound passed
  return (
    codeOfErrorClass(edge.error as ErrorClass) !== ITEMS_LIMIT ||
    isStrictItems(defined(edge.launch))
  );
}

/** One run's decisions over one workflow's graph, and the edges every path covered so far. */
export class PathDirector {
  /** Each driven visit: the node and the edge it was told to take. */
  readonly chosen: { readonly node: string; readonly edge: FlowEdge }[] = [];
  readonly #visits = new Map<string, number>();
  readonly #hot: ReadonlySet<string>;
  /**
   * A branch error a launcher's `JoinError` asked for: thrown by its last branch, so the join has
   * finished branches to undo, newest first.
   */
  #branchFailure: { readonly error: ErrorClass; readonly at: number; seen: number } | undefined;

  constructor(
    readonly graph: RuntimeGraph,
    private readonly covered: ReadonlySet<string>,
    private readonly rng: FuzzRng,
    private readonly maxLoopVisits: number,
  ) {
    this.#hot = hotNodesOf(graph.analysis.graph.edges, covered);
  }

  /** How many items the input of `start` holds, when the start launches a join this path is to fail; undefined for any. */
  itemsOfStart(start: string): number | undefined {
    const { edges } = this.graph.analysis.graph;
    // a start has nothing to decide but this
    if (!edges.some((edge) => edge.from === start && edge.kind === EdgeKind.JoinError)) return;
    return (this.orderFor(start) as GiveOrder).items;
  }

  /** The order for a visit of `nodeId`; `undefined` for a node this graph does not hold. */
  orderFor(nodeId: string): NodeOrder | undefined {
    if (!this.graph.nodes.has(nodeId)) return undefined;
    const visits = (this.#visits.get(nodeId) ?? 0) + 1;
    this.#visits.set(nodeId, visits);
    const failure = this.#branchFailure;
    if (failure !== undefined && this.graph.branchNodes.has(nodeId)) {
      failure.seen += 1;
      if (failure.seen === failure.at) {
        this.#branchFailure = undefined;
        return { kind: "throw", error: failure.error };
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
        return { kind: "give", variant: defined(edge.caseKey) };
      case EdgeKind.Error:
        return { kind: "throw", error: edge.error as ErrorClass };
      case EdgeKind.JoinError:
        return this.#joinFailure(edge);
      default:
        return { kind: "give" };
    }
  }

  /** A launch's failure: past its strict `maxItems`, or its last branch throwing the handler's class. */
  #joinFailure(edge: FlowEdge): NodeOrder {
    const launch = defined(edge.launch);
    const error = edge.error as ErrorClass;
    if (codeOfErrorClass(error) === ITEMS_LIMIT)
      return { kind: "give", items: defined(launch.maxItems) + 1 };
    const items = failingBranchesOf(launch);
    this.#branchFailure = { error, at: items, seen: 0 };
    return { kind: "give", items };
  }

  /** The edge a visit takes: an uncovered one first, a way out of a loop past its visits, toward an uncovered one, seeded. */
  #pick(nodeId: string, visits: number): FlowEdge | undefined {
    const ways = this.graph.analysis.graph.edges.filter(
      (edge) => edge.from === nodeId && isDrivable(edge),
    );
    if (ways.length === 0) return undefined;
    const leaving = ways.filter((edge) => !this.#visits.has(edge.to));
    const pool = visits > this.maxLoopVisits && leaving.length > 0 ? leaving : ways;
    const uncovered = pool.filter((edge) => !this.covered.has(edgeKey(edge)));
    if (uncovered.length > 0) return this.rng.pick(uncovered);
    const towards = pool.filter((edge) => this.#hot.has(edge.to));
    return this.rng.pick(towards.length > 0 ? towards : pool);
  }
}
