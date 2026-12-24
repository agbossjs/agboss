import type { Class } from "../../components/injection.js";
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
import { DRIVEN } from "./path-checks.js";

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

/** How many of the `driven` branches of `launch` run when its join is to fail: a fixed launch has the ones it lists. */
function failingBranchesOf(launch: FlowLaunch, driven: readonly string[]): number {
  const { form, maxItems, takeFirst } = launch;
  const most = BRANCHES_OF_FAILED_JOIN;
  if (form === "in-parallel") return Math.min(most, driven.length);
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

/** A driven visit: the node and the edge it was told to take. */
export interface ChosenEdge {
  readonly node: string;
  readonly edge: FlowEdge;
}

/** A failure a launcher's `JoinError` asked for, until a branch of that launch throws it. */
interface BranchFailure {
  readonly choice: ChosenEdge;
  readonly error: ErrorClass;
  readonly branches: ReadonlySet<string>;
  /** Which of the driven branches throws: the last, so that the join has finished ones to undo, newest first. */
  readonly at: number;
  seen: number;
}

/** One run's decisions over one workflow's graph, and the edges every path covered so far. */
export class PathDirector {
  /** Each driven visit, in order. */
  readonly chosen: ChosenEdge[] = [];
  /** The join errors among them that no branch threw: the join went its other way. */
  readonly #unthrown = new Set<ChosenEdge>();
  readonly #visits = new Map<string, number>();
  readonly #hot: ReadonlySet<string>;
  #branchFailure: BranchFailure | undefined;

  constructor(
    readonly graph: RuntimeGraph,
    private readonly covered: ReadonlySet<string>,
    private readonly rng: FuzzRng,
    private readonly maxLoopVisits: number,
    /** The components that run their own code: they are given no order. */
    private readonly real: ReadonlySet<Class> = new Set(),
  ) {
    this.#hot = hotNodesOf(graph.analysis.graph.edges, covered);
  }

  /** The chosen edges the run could take: a join's error only once a branch threw it. */
  taken(): readonly ChosenEdge[] {
    return this.chosen.filter((choice) => !this.#unthrown.has(choice));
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
    const failure = this.#failureAt(nodeId);
    if (failure !== undefined) return failure;
    const edge = this.#pick(nodeId, visits);
    if (edge === undefined) return { kind: "give" };
    const choice = { node: nodeId, edge };
    this.chosen.push(choice);
    return this.#orderOf(choice);
  }

  /** The failure `nodeId` is to throw, as the last driven branch of the launch it was ordered for. */
  #failureAt(nodeId: string): NodeOrder | undefined {
    const failure = this.#branchFailure;
    // a launcher asked again launches again: what its last launch did not throw is over
    if (failure?.choice.node === nodeId) this.#branchFailure = undefined;
    if (!failure?.branches.has(nodeId)) return undefined;
    failure.seen += 1;
    if (failure.seen !== failure.at) return undefined;
    this.#branchFailure = undefined;
    this.#unthrown.delete(failure.choice);
    return { kind: "throw", error: failure.error };
  }

  /** What taking the edge of `choice` asks of its node. */
  #orderOf(choice: ChosenEdge): NodeOrder {
    const { edge } = choice;
    switch (edge.kind) {
      case EdgeKind.Route:
        return { kind: "route", target: edge.to };
      case EdgeKind.Case:
        return { kind: "give", variant: defined(edge.caseKey) };
      case EdgeKind.Error:
        return { kind: "throw", error: edge.error as ErrorClass };
      case EdgeKind.JoinError:
        return this.#joinFailure(choice);
      default:
        return { kind: "give" };
    }
  }

  /** A launch's failure: past its strict `maxItems`, or its last branch throwing the handler's class. */
  #joinFailure(choice: ChosenEdge): NodeOrder {
    const { edge } = choice;
    const launch = defined(edge.launch);
    const error = edge.error as ErrorClass;
    if (codeOfErrorClass(error) === ITEMS_LIMIT)
      return { kind: "give", items: defined(launch.maxItems) + 1 };
    const branches = this.#drivenOf(launch);
    const at = failingBranchesOf(launch, branches);
    this.#branchFailure = { choice, error, branches: new Set(branches), at, seen: 0 };
    this.#unthrown.add(choice);
    return { kind: "give", items: at };
  }

  /** The branches of `launch` the fuzzer gives orders to, as listed: no child workflow and no real component. */
  #drivenOf({ listed }: FlowLaunch): readonly string[] {
    return listed.filter((id) => {
      const { component, declaration } = defined(this.graph.nodes.get(id));
      return DRIVEN.has(declaration.kind) && !this.real.has(component);
    });
  }

  /** Whether an edge of a node's own choice can be driven: an error's class is thrown, a launch's items bounded. */
  #isDrivable(edge: FlowEdge): boolean {
    if (edge.kind !== EdgeKind.JoinError) return DECIDING.has(edge.kind);
    const launch = defined(edge.launch);
    // a join's own error is a strict per-item bound passed, or a branch that throws it
    if (codeOfErrorClass(edge.error as ErrorClass) === ITEMS_LIMIT) return isStrictItems(launch);
    return this.#drivenOf(launch).length > 0;
  }

  /** The edge a visit takes: an uncovered one first, a way out of a loop past its visits, toward an uncovered one, seeded. */
  #pick(nodeId: string, visits: number): FlowEdge | undefined {
    const ways = this.graph.analysis.graph.edges.filter(
      (edge) => edge.from === nodeId && this.#isDrivable(edge),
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
