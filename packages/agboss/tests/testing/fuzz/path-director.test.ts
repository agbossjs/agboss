import { describe, expect, it } from "vitest";
import { defined } from "../../../src/testing/defined.js";
import { LimitError } from "../../../src/core/error-families/limit-errors.js";
import { StepError } from "../../../src/core/error-families/step-errors.js";
import {
  EdgeKind,
  edgeKey,
  type FlowEdge,
  type FlowLaunch,
} from "../../../src/flow/analyse/flow-graph.js";
import type { Class } from "../../../src/components/injection.js";
import { QuorumKind, type ErrorClass, type Quorum } from "../../../src/flow/ast.js";
import type { ComponentName } from "../../../src/flow/registry.js";
import type { RuntimeGraph } from "../../../src/flow/runtime/graph-model.js";
import { TestEnvironment } from "../../../src/testing/environment.js";
import { FuzzRng } from "../../../src/testing/fuzz/fuzz-rng.js";
import { failingBranchesOf } from "../../../src/testing/fuzz/failing-launch.js";
import { PathDirector } from "../../../src/testing/fuzz/path-director.js";
import { CodeReviewApplication } from "../fixtures/code-review.workflow.js";
import {
  FuzzShopApplication,
  PackingError,
  PaymentDeclinedError,
} from "./fixtures/fuzz-shop.application.js";

/** #1623 — how a path chooses its way at each node: exactly, on the shop's and the review loop's graphs. */

const graphOf = async (
  application: Parameters<typeof TestEnvironment.of>[0],
): Promise<RuntimeGraph> =>
  defined((await TestEnvironment.of(application)).assembled.workflows[0]).graph;

const PACK = "pack-line-action" as ComponentName;
const RESERVE = "reserve-stock-action" as ComponentName;

const shop = await graphOf(FuzzShopApplication);
const review = await graphOf(CodeReviewApplication);

/** The edge `from → to` of `kind` (and of `error`, when named) of `graph`. */
function edgeOf(
  graph: RuntimeGraph,
  from: string,
  to: string,
  kind: EdgeKind,
  error?: string,
): FlowEdge {
  const found = graph.analysis.graph.edges.find(
    (edge) =>
      edge.from === from &&
      edge.to === to &&
      edge.kind === kind &&
      (error === undefined || edge.error?.name === error),
  );
  if (found === undefined) throw new Error(`no edge ${from} → ${to}`);
  return found;
}

/** A director over `graph` with every edge covered but `open`. */
function directorOf(graph: RuntimeGraph, open: readonly FlowEdge[], maxLoopVisits = 1, seed = 1) {
  const keys = new Set(open.map(edgeKey));
  const covered = new Set(graph.analysis.graph.edges.map(edgeKey).filter((key) => !keys.has(key)));
  return new PathDirector(graph, covered, new FuzzRng(seed), maxLoopVisits);
}

describe("PathDirector", () => {
  it("takes an uncovered edge: a oneOf branch's class, a route, an error to throw", () => {
    const large = edgeOf(shop, "triage-agent", "list-lines-action", EdgeKind.Case);
    const toLarge = directorOf(shop, [large]);
    expect(toLarge.orderFor("triage-agent")).toEqual({ kind: "give", variant: "LargeOrderDto" });
    expect(toLarge.chosen).toEqual([{ node: "triage-agent", edge: large }]);
    const ship = edgeOf(shop, "ship-gate-router", "ship-parcel-action", EdgeKind.Route);
    expect(directorOf(shop, [ship]).orderFor("ship-gate-router")).toEqual({
      kind: "route",
      target: "ship-parcel-action",
    });
    const declined = edgeOf(shop, "charge-card-action", "release-stock-action", EdgeKind.Error);
    expect(directorOf(shop, [declined]).orderFor("charge-card-action")).toEqual({
      kind: "throw",
      error: PaymentDeclinedError,
    });
  });

  it("steers toward a node from which an uncovered edge is reached", () => {
    const held = edgeOf(shop, "ship-gate-router", "held-workflow-finish", EdgeKind.Route);
    for (const seed of [1, 2, 3, 4]) {
      const director = directorOf(shop, [held], 1, seed);
      expect(director.orderFor("triage-agent")).toEqual({ kind: "give", variant: "SmallOrderDto" });
    }
    const sealed = edgeOf(shop, "seal-box-action", "packed-workflow-finish", EdgeKind.Next);
    for (const seed of [1, 2, 3, 4]) {
      const director = directorOf(shop, [sealed], 1, seed);
      expect(director.orderFor("triage-agent")).toEqual({ kind: "give", variant: "LargeOrderDto" });
      expect(director.orderFor("list-lines-action")).toEqual({ kind: "give" });
      expect(director.chosen.map(({ edge }) => edge.kind)).toEqual([EdgeKind.Case, EdgeKind.Join]);
    }
  });

  it("chooses among covered ways by its seed when none leads anywhere new", () => {
    const variants = [1, 2, 3, 4, 5, 6].map(
      (seed) =>
        (directorOf(shop, [], 1, seed).orderFor("triage-agent") as { variant: string }).variant,
    );
    expect(new Set(variants)).toEqual(new Set(["LargeOrderDto", "SmallOrderDto"]));
  });

  it("asks a launch for more items than its strict maxItems for LimitError.Items", () => {
    const items = edgeOf(
      shop,
      "list-lines-action",
      "rejected-workflow-finish",
      EdgeKind.JoinError,
      "LimitError.Items",
    );
    expect(items.error).toBe(LimitError.Items);
    expect(directorOf(shop, [items]).orderFor("list-lines-action")).toEqual({
      kind: "give",
      items: 4,
    });
  });

  it("fails a join through its last branch, after the others finished", () => {
    const packing = edgeOf(
      shop,
      "list-lines-action",
      "rejected-workflow-finish",
      EdgeKind.JoinError,
      "PackingError",
    );
    const director = directorOf(shop, [packing]);
    expect(director.orderFor("list-lines-action")).toEqual({ kind: "give", items: 3 });
    expect(director.orderFor("pack-line-action")).toEqual({ kind: "give" });
    expect(director.orderFor("pack-line-action")).toEqual({ kind: "give" });
    expect(director.taken()).toEqual([]);
    expect(director.orderFor("pack-line-action")).toEqual({ kind: "throw", error: PackingError });
    expect(director.orderFor("pack-line-action")).toEqual({ kind: "give" });
    expect(director.chosen).toEqual([{ node: "list-lines-action", edge: packing }]);
    expect(director.taken()).toEqual(director.chosen);
  });

  it("gives a plain value at a node of one way, nothing at a node of another graph", () => {
    const director = directorOf(shop, []);
    expect(director.orderFor("reserve-stock-action")).toEqual({ kind: "give" });
    expect(director.chosen.map(({ node }) => node)).toEqual(["reserve-stock-action"]);
    expect(director.orderFor("pack-line-action")).toEqual({ kind: "give" });
    expect(director.orderFor("coder-agent")).toBeUndefined();
    expect(director.chosen).toHaveLength(1);
  });

  it("steers a loop out once a node was visited maxLoopVisits times", () => {
    const back = edgeOf(review, "review-gate-router", "coder-agent", EdgeKind.Route);
    const loopOnce = (maxLoopVisits: number): unknown[] => {
      const director = directorOf(review, [back], maxLoopVisits);
      const orders = [];
      for (let round = 0; round < 2; round += 1) {
        director.orderFor("coder-agent");
        director.orderFor("reviewer-agent");
        orders.push(director.orderFor("review-gate-router"));
      }
      return orders;
    };
    expect(loopOnce(1)).toEqual([
      { kind: "route", target: "coder-agent" },
      { kind: "route", target: "pull-request-workflow-finish" },
    ]);
    expect(loopOnce(2)).toEqual([
      { kind: "route", target: "coder-agent" },
      { kind: "route", target: "coder-agent" },
    ]);
  });
});

/** A launch's bound: none, a strict `maxItems` or a slicing `takeFirst`. */
interface Bound {
  readonly maxItems?: number;
  readonly takeFirst?: number;
}

/** The shop's graph cut to its launcher's join error, which catches `error`, over a launch of `bound`. */
function launchGraphOf(
  error: ErrorClass,
  bound: Bound,
  over: Partial<Pick<FlowLaunch, "listed" | "form">> = {},
): RuntimeGraph {
  const joinError = edgeOf(
    shop,
    "list-lines-action",
    "rejected-workflow-finish",
    EdgeKind.JoinError,
  );
  const { launcher, call, form, branches, listed, isRouterLaunch } = defined(joinError.launch);
  const launch = { launcher, call, form, branches, listed, isRouterLaunch, ...bound, ...over };
  const edges = [{ ...joinError, error, launch }];
  return { ...shop, analysis: { ...shop.analysis, graph: { ...shop.analysis.graph, edges } } };
}

describe("PathDirector at a start (#1873)", () => {
  it("decides nothing at a start that catches no join's error", () => {
    const director = directorOf(shop, []);
    expect(director.itemsOfStart(defined(shop.starts[0]))).toBeUndefined();
    expect(director.chosen).toEqual([]);
  });
});

describe("PathDirector over a launch's bounds", () => {
  const orderOfLauncher = (error: ErrorClass, bound: Bound) =>
    new PathDirector(launchGraphOf(error, bound), new Set(), new FuzzRng(1), 1).orderFor(
      "list-lines-action",
    );

  it("fails a join through its last branch, of at most three, or of the launch's bound", () => {
    expect(orderOfLauncher(PackingError, {})).toEqual({ kind: "give", items: 3 });
    expect(orderOfLauncher(PackingError, { maxItems: 2 })).toEqual({ kind: "give", items: 2 });
    expect(orderOfLauncher(PackingError, { maxItems: 5 })).toEqual({ kind: "give", items: 3 });
    expect(orderOfLauncher(PackingError, { takeFirst: 2 })).toEqual({ kind: "give", items: 2 });
  });

  it("orders a failure of the launch's own branches only: another launch's are not failed by it", () => {
    const graph = launchGraphOf(PackingError, {}, { listed: [RESERVE] });
    const director = new PathDirector(graph, new Set(), new FuzzRng(1), 1);
    expect(director.orderFor("list-lines-action")).toEqual({ kind: "give", items: 3 });

    for (let visit = 0; visit < 4; visit += 1)
      expect(director.orderFor("pack-line-action")).toEqual({ kind: "give" });
    expect(director.taken()).toEqual([]);
  });

  it("drops a failure no branch threw when its launcher is asked again", () => {
    const failing = launchGraphOf(PackingError, {});
    const { graph } = failing.analysis;
    const [joinError] = graph.edges;
    const joined = edgeOf(shop, "list-lines-action", "seal-box-action", EdgeKind.Join);
    const edges = [defined(joinError), joined];
    const both = { ...failing, analysis: { ...failing.analysis, graph: { ...graph, edges } } };
    const covered = new Set([edgeKey(joined)]);
    const director = new PathDirector(both, covered, new FuzzRng(1), 1);
    expect(director.orderFor("list-lines-action")).toEqual({ kind: "give", items: 3 });

    // the way through is the one left once the error's target was visited
    director.orderFor("rejected-workflow-finish");
    expect(director.orderFor("list-lines-action")).toEqual({ kind: "give" });
    for (let visit = 0; visit < 4; visit += 1)
      expect(director.orderFor("pack-line-action")).toEqual({ kind: "give" });
    expect(director.taken().map(({ edge }) => edge.kind)).toEqual([EdgeKind.Join]);
  });

  it("counts the branches the fuzzer drives, and picks no join error when it drives none", () => {
    const packer = defined(shop.nodes.get("pack-line-action")).component;
    const orderOf = (listed: readonly ComponentName[], real: readonly Class[]) =>
      new PathDirector(
        launchGraphOf(PackingError, {}, { form: "in-parallel", listed }),
        new Set(),
        new FuzzRng(1),
        1,
        new Set(real),
      ).orderFor("list-lines-action");

    expect(orderOf([PACK, RESERVE], [])).toEqual({ kind: "give", items: 2 });
    expect(orderOf([PACK, RESERVE], [packer])).toEqual({ kind: "give", items: 1 });
    expect(orderOf([PACK], [packer])).toEqual({ kind: "give" });
  });

  it("passes a strict maxItems for LimitError.Items, and never a bound that only slices", () => {
    expect(orderOfLauncher(LimitError.Items, { maxItems: 5 })).toEqual({ kind: "give", items: 6 });
    expect(orderOfLauncher(LimitError.Items, { takeFirst: 5 })).toEqual({ kind: "give" });
  });
});

describe("failingBranchesOf a launch per item under a quorum", () => {
  /** How many branches run, the last failing, when `error` is caught over at most three items joined by `quorum`. */
  const countOf = (error: ErrorClass, quorum: Quorum): number | undefined => {
    const cut = launchGraphOf(error, { maxItems: 3 });
    const { graph } = cut.analysis;
    const joinError = defined(graph.edges[0]);
    const launch = defined(joinError.launch);
    const joined = edgeOf(shop, "list-lines-action", "seal-box-action", EdgeKind.Join);
    const join = { ...defined(joined.join), launch, quorum };
    const edges = [joinError, { ...joined, launch, join }];
    const under = { ...cut, analysis: { ...cut.analysis, graph: { ...graph, edges } } };
    return failingBranchesOf(under, joinError, new Set())?.count;
  };

  it("fails one that needs every item, by the error of the quorum itself", () => {
    const { QuorumNotReached } = StepError;
    expect(countOf(QuorumNotReached, { kind: QuorumKind.Count, min: 3 })).toBe(3);
    expect(countOf(QuorumNotReached, { kind: QuorumKind.Count, min: 2 })).toBeUndefined();
    expect(countOf(QuorumNotReached, { kind: QuorumKind.Groups, groups: [] })).toBeUndefined();
    expect(countOf(PackingError, { kind: QuorumKind.Count, min: 3 })).toBeUndefined();
  });
});
