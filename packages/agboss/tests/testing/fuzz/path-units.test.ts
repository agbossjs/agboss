import { describe, expect, it } from "vitest";
import type { Class } from "../../../src/components/injection.js";
import { defined } from "../../../src/testing/defined.js";
import { Tool } from "../../../src/index.js";
import { EdgeKind, edgeKey, type FlowEdge } from "../../../src/flow/analyse/flow-graph.js";
import { listOf, oneOf, optional } from "../../../src/flow/dto-wrappers.js";
import type { RuntimeGraph, RuntimeNode } from "../../../src/flow/runtime/graph-model.js";
import { TestEnvironment } from "../../../src/testing/environment.js";
import { generateDtoValues } from "../../../src/testing/fuzz/dto-generator.js";
import { FUZZED_FAILURE, fuzzedErrorOf } from "../../../src/testing/fuzz/fuzzed-errors.js";
import { FuzzRng } from "../../../src/testing/fuzz/fuzz-rng.js";
import { traversedEdgesOf } from "../../../src/testing/fuzz/path-checks.js";
import type { NodeOrder } from "../../../src/testing/fuzz/path-director.js";
import {
  isModelNode,
  patchFileModels,
  patchInstance,
  scriptedTurnOf,
  type Driving,
} from "../../../src/testing/fuzz/path-drivers.js";
import { ModelImageRedactor } from "../../../src/files/file-redactor.js";
import { ModelFileTranscriber } from "../../../src/files/file-transcriber.js";
import { outputValueOf, startInputOf } from "../../../src/testing/fuzz/shape-values.js";
import { seconds } from "../../../src/units/index.js";
import { CodeReviewApplication, CodeDto, ReviewGate } from "../fixtures/code-review.workflow.js";
import { FuzzNoteApplication } from "./fixtures/fuzz-family.application.js";
import {
  ChargeDto,
  FuzzShopApplication,
  HeldWorkflowFinish,
  LargeOrderDto,
  LineDto,
  PaymentDeclinedError,
  ReleaseStockAction,
  ReserveStockAction,
  ReservationDto,
  ShipGateRouter,
  ShipParcelAction,
  SmallOrderDto,
  TriageAgent,
  UnpackLineAction,
} from "./fixtures/fuzz-shop.application.js";

/** #1623 — the parts of a path, each on its own: the edges it took, how it drives a node, its values. */

const graphOf = async (
  application: Parameters<typeof TestEnvironment.of>[0],
): Promise<RuntimeGraph> =>
  defined((await TestEnvironment.of(application)).assembled.workflows[0]).graph;

const shop = await graphOf(FuzzShopApplication);
const review = await graphOf(CodeReviewApplication);
const note = await graphOf(FuzzNoteApplication);

const edgeOf = (graph: RuntimeGraph, from: string, to: string): FlowEdge =>
  defined(graph.analysis.graph.edges.find((edge) => edge.from === from && edge.to === to));

const nodeOf = (graph: RuntimeGraph, id: string): RuntimeNode => defined(graph.nodes.get(id));

describe("traversedEdgesOf", () => {
  const large = [
    "shop-workflow-start",
    "triage-agent",
    "list-lines-action",
    "pack-line-action#12",
    "seal-box-action",
    "packed-workflow-finish",
  ];

  it("counts a driven node's chosen edge once its target ran after it, a start's and a launch's when both ran", () => {
    const chosen = [
      edgeOf(shop, "triage-agent", "list-lines-action"),
      defined(
        shop.analysis.graph.edges.find(
          (edge) => edge.from === "list-lines-action" && edge.kind === EdgeKind.Join,
        ),
      ),
      edgeOf(shop, "seal-box-action", "packed-workflow-finish"),
    ];
    expect(
      traversedEdgesOf(
        shop,
        large,
        chosen.map((edge) => ({ edge })),
      ),
    ).toEqual(
      [
        ...chosen,
        edgeOf(shop, "shop-workflow-start", "triage-agent"),
        edgeOf(shop, "list-lines-action", "pack-line-action"),
      ]
        .map(edgeKey)
        .sort(),
    );
  });

  it("counts no driven node's edge it was not told to take, nor one whose target never ran after it", () => {
    expect(traversedEdgesOf(shop, large, [])).toEqual(
      [
        edgeOf(shop, "shop-workflow-start", "triage-agent"),
        edgeOf(shop, "list-lines-action", "pack-line-action"),
      ]
        .map(edgeKey)
        .sort(),
    );
    const backwards = ["triage-agent", "shop-workflow-start"];
    const toTriage = { edge: edgeOf(shop, "shop-workflow-start", "triage-agent") };
    expect(traversedEdgesOf(shop, backwards, [toTriage])).toEqual([]);
    expect(traversedEdgesOf(shop, ["shop-workflow-start"], [])).toEqual([]);
    const never = { edge: edgeOf(shop, "reserve-stock-action", "charge-card-action") };
    expect(traversedEdgesOf(shop, ["reserve-stock-action"], [never])).toEqual([]);
    const notStarted = { edge: edgeOf(shop, "charge-card-action", "ship-gate-router") };
    expect(traversedEdgesOf(shop, ["ship-gate-router"], [notStarted])).toEqual([]);
  });

  it("ignores error and join-error edges of undriven nodes, and normal edges of a start whose join was made to fail", () => {
    const startId = "fake-start";
    const errEdge: FlowEdge = {
      from: startId,
      to: "after",
      kind: EdgeKind.Error,
      writes: [],
    } as never;
    const joinErrEdge: FlowEdge = {
      from: startId,
      to: "after",
      kind: EdgeKind.JoinError,
      writes: [],
    } as never;
    const joinEdge: FlowEdge = {
      from: startId,
      to: "after",
      kind: EdgeKind.Join,
      writes: [],
    } as never;
    const fakeGraph: RuntimeGraph = {
      nodes: new Map([[startId, { declaration: { kind: "start" } }]]),
      analysis: { graph: { edges: [errEdge, joinErrEdge, joinEdge] } },
    } as never;
    // neither error nor join-error is read passively
    expect(
      traversedEdgesOf(
        {
          ...fakeGraph,
          analysis: { graph: { edges: [errEdge, joinErrEdge] } },
        } as never,
        [startId, "after"],
        [],
      ),
    ).toEqual([]);
    // when the start has a driven edge, its passive Join edge is not read either
    expect(traversedEdgesOf(fakeGraph, [startId, "after"], [{ edge: joinErrEdge }])).toEqual([
      edgeKey(joinErrEdge),
    ]);
  });
});

/** A driving that answers every node with `order`, on the shop's graph first. */
const drivingOf = (
  order: NodeOrder | undefined,
  graphs: readonly RuntimeGraph[] = [shop],
): Driving => ({
  orderFor: () => order,
  rng: new FuzzRng(3),
  dto: { seed: 3, cursor: 0 },
  graphs,
  picking: new Set(),
});

/** An instance of `component` patched under `driving`. */
function patched(
  component: new () => object,
  driving: Driving,
  real: readonly Class[] = [],
): object {
  const instance = new component();
  patchInstance(instance, driving, new Set(real));
  return instance;
}

/** What `instance`'s method `name` answers, called with no arguments. */
function callOn(instance: object, name: "execute" | "route"): unknown {
  const method: unknown = Reflect.get(instance, name);
  if (typeof method !== "function") throw new TypeError(`no ${name}`);
  const answer: unknown = Reflect.apply(method, instance, []);
  return answer;
}

@Tool({
  name: "lookup-fuzz-tool",
  description: "Looks up",
  effect: "read-only",
  timeout: seconds(1),
  input: LineDto,
  output: LineDto,
})
class LookupTool {
  execute(): Promise<LineDto> {
    return Promise.resolve({ sku: "own", quantity: 1 });
  }
}

describe("patchInstance", () => {
  it("answers an action with a value of its output, or throws the order's error", async () => {
    const reserve = patched(ReserveStockAction, drivingOf({ kind: "give" }));
    const [first] = generateDtoValues(ReservationDto, { seed: 3 });
    await expect(callOn(reserve, "execute")).resolves.toEqual(first);
    const charge = patched(
      ReserveStockAction,
      drivingOf({ kind: "throw", error: PaymentDeclinedError }),
    );
    expect(() => callOn(charge, "execute")).toThrow(PaymentDeclinedError);
    expect(() => callOn(charge, "execute")).toThrow(FUZZED_FAILURE);
  });

  it("answers an action no node is — an undo — with a value of its output; leaves other classes and real ones alone", async () => {
    const unpack = patched(UnpackLineAction as never, drivingOf(undefined));
    await expect(callOn(unpack, "execute")).resolves.toBeUndefined();
    const lookup = patched(LookupTool, drivingOf(undefined));
    await expect(callOn(lookup, "execute")).resolves.toEqual({ sku: "own", quantity: 1 });
    const real = patched(ReleaseStockAction as never, drivingOf({ kind: "give" }), [
      ReleaseStockAction,
    ]);
    expect(Reflect.get(real, "execute")).toBe(Reflect.get(ReleaseStockAction.prototype, "execute"));
  });

  it("patches ModelImageRedactor and ModelFileTranscriber only", async () => {
    const redactor = Object.create(ModelImageRedactor.prototype) as {
      redactWith: (b: unknown, a: unknown, file: unknown) => Promise<unknown>;
    };
    patchFileModels(redactor);
    await expect(redactor.redactWith(null, null, { id: "f1" })).resolves.toEqual({
      file: { id: "f1" },
      found: [],
    });
    expect(Reflect.get(redactor, "transcribeWith")).toBeUndefined();

    const transcriber = Object.create(ModelFileTranscriber.prototype) as {
      transcribeWith: () => Promise<unknown>;
    };
    patchFileModels(transcriber);
    await expect(transcriber.transcribeWith()).resolves.toEqual({
      text: "a transcription the path fuzzer gave",
    });
    expect(Reflect.get(transcriber, "redactWith")).toBeUndefined();

    const plain: Record<string, unknown> = {};
    patchFileModels(plain);
    expect(plain.redactWith).toBeUndefined();
    expect(plain.transcribeWith).toBeUndefined();
  });

  it("routes a code router to the order's target, else to a seeded route of its own", () => {
    const toShip = patched(
      ShipGateRouter,
      drivingOf({ kind: "route", target: "ship-parcel-action" }),
    );
    expect(callOn(toShip, "route")).toBe(ShipParcelAction);
    const anyRoute = [1, 2, 3, 4, 5, 6].map((seed) => {
      const driving = { ...drivingOf({ kind: "give" }), rng: new FuzzRng(seed) };
      return callOn(patched(ShipGateRouter, driving), "route");
    });
    expect(new Set(anyRoute)).toEqual(new Set([ShipParcelAction, HeldWorkflowFinish]));
    const failing = patched(
      ShipGateRouter,
      drivingOf({ kind: "throw", error: PaymentDeclinedError }),
    );
    expect(() => callOn(failing, "route")).toThrow(PaymentDeclinedError);
  });
});

describe("scriptedTurnOf", () => {
  it("answers a text agent with a reply", () => {
    const textAgent = nodeOf(note, "family-note-agent");
    expect(scriptedTurnOf(textAgent, drivingOf(undefined), {})).toEqual({
      kind: "reply",
      text: "a reply the path fuzzer gave (#1623)",
      details: {},
    });
  });

  it("answers an agent with a value of the variant asked for", () => {
    const turn = scriptedTurnOf(
      nodeOf(shop, "triage-agent"),
      drivingOf({ kind: "give", variant: "LargeOrderDto" }),
      {},
    );
    const [first] = generateDtoValues(LargeOrderDto, { seed: 3 });
    expect(turn).toEqual({ kind: "answer", dto: LargeOrderDto, value: first, details: {} });
    const small = scriptedTurnOf(
      nodeOf(shop, "triage-agent"),
      drivingOf({ kind: "give", variant: "SmallOrderDto" }),
      {},
    );
    expect(small).toMatchObject({ kind: "answer", dto: SmallOrderDto });
  });

  it("answers a model router with no order by one of its routes", () => {
    const turn = scriptedTurnOf(
      nodeOf(review, "review-gate-router"),
      drivingOf(undefined, [review]),
      {},
    );
    expect(turn).toMatchObject({ kind: "route" });
  });

  it("answers a model router with its route, an agent's error by throwing it", () => {
    const route = scriptedTurnOf(
      nodeOf(review, "review-gate-router"),
      drivingOf({ kind: "route", target: "coder-agent" }, [review]),
      {},
    );
    expect(route).toEqual({
      kind: "route",
      targets: [review.nodes.get("coder-agent")?.component],
      details: {},
    });
    expect(() =>
      scriptedTurnOf(
        nodeOf(review, "coder-agent"),
        drivingOf({ kind: "throw", error: PaymentDeclinedError }, [review]),
        {},
      ),
    ).toThrow(PaymentDeclinedError);
    expect(
      scriptedTurnOf(nodeOf(review, "coder-agent"), drivingOf(undefined, [review]), {}),
    ).toMatchObject({
      kind: "answer",
      dto: CodeDto,
    });
  });

  it("knows the nodes a model answers", () => {
    expect(isModelNode(nodeOf(shop, "triage-agent"))).toBe(true);
    expect(isModelNode(nodeOf(review, "review-gate-router"))).toBe(true);
    expect(isModelNode(nodeOf(shop, "ship-gate-router"))).toBe(false);
    expect(isModelNode(nodeOf(shop, "reserve-stock-action"))).toBe(false);
    expect(TriageAgent).toBeDefined();
    expect(ReviewGate).toBeDefined();
  });
});

describe("outputValueOf and startInputOf", () => {
  const values = { seed: 3, cursor: 1 };
  const lines = generateDtoValues(LineDto, { seed: 3 });

  it("takes a DTO's value at the cursor, a list's from it, a oneOf's variant asked for", () => {
    expect(outputValueOf(undefined, new FuzzRng(3), values)).toEqual({
      dto: undefined,
      value: undefined,
      isList: false,
    });
    expect(outputValueOf(LineDto, new FuzzRng(3), values)).toEqual({
      dto: LineDto,
      value: lines[1],
      isList: false,
    });
    expect(outputValueOf(listOf(LineDto), new FuzzRng(3), values)).toEqual({
      dto: LineDto,
      value: [lines[1], lines[2 % lines.length]],
      isList: true,
    });
    expect(outputValueOf(listOf(LineDto), new FuzzRng(3), values, { items: 3 }).value).toHaveLength(
      3,
    );
    const charges = generateDtoValues(ChargeDto, { seed: 3 });
    expect(
      outputValueOf(oneOf(LineDto, ChargeDto), new FuzzRng(3), values, { variant: "ChargeDto" }),
    ).toEqual({
      dto: ChargeDto,
      value: charges[1],
      isList: false,
    });
  });

  it("builds a start's input: a DTO, a list, or a map of fields with their optional ones present", () => {
    expect(startInputOf(LineDto, new FuzzRng(3), values)).toEqual(lines[1]);
    expect(startInputOf(listOf(LineDto), new FuzzRng(3), values)).toHaveLength(2);
    const input = startInputOf(
      { line: LineDto, extra: optional(LineDto) },
      new FuzzRng(3),
      values,
    ) as Record<string, unknown>;
    expect(Object.keys(input)).toEqual(["line", "extra"]);
    expect(input.line).toEqual(
      outputValueOf(LineDto, new FuzzRng(3).fork("input:line"), values).value,
    );
    expect(input.extra).toBeDefined();
  });
});

describe("fuzzedErrorOf", () => {
  it("builds the class with no arguments, else throws a plain error caused by one", () => {
    const declined = fuzzedErrorOf(PaymentDeclinedError);
    expect(declined).toBeInstanceOf(PaymentDeclinedError);
    expect(declined.message).toBe(FUZZED_FAILURE);
    class Argumentless extends Error {
      constructor(...args: readonly unknown[]) {
        super("built");
        if (args.length > 0) throw new TypeError("takes no arguments");
      }
    }
    expect(fuzzedErrorOf(Argumentless)).toBeInstanceOf(Argumentless);
    class Refusing extends Error {
      constructor() {
        super("never");
        throw new Error("refused");
      }
    }
    class NotAnError {
      readonly isError = false;
    }
    for (const odd of [Refusing, NotAnError]) {
      const thrown = fuzzedErrorOf(odd);
      expect(thrown.constructor).toBe(Error);
      expect(thrown.message).toBe(FUZZED_FAILURE);
      expect(thrown.cause).toBeInstanceOf(odd);
    }
    expect(FUZZED_FAILURE).toBe("a failure the path fuzzer injected (#1623)");
  });
});
