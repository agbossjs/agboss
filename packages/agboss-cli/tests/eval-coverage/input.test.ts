/** #867: the suites of a project as coverage reads them: each case with its state in the ledger. */
import type { Class } from "@agboss/core";
import { ItemState, type FoundEvalSuite } from "@agboss/core/internal";
import {
  EvalSuite,
  evalCase,
  type EvalNodeSuiteOptions,
  type EvalSuiteOptions,
} from "@agboss/core/eval";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { Analysis } from "../../src/eval/approve-analysis.js";
import { suitesOf, type GraphRead } from "../../src/eval/node-coverage/input.js";
import { CaseCoverageState } from "../../src/eval/node-coverage/model.js";

/** Stand-ins of components: only their identity matters. */
const component = (id: string): Class =>
  class {
    readonly id = id;
  };
const TriageRouter = component("triage-router");
const RefundAgent = component("refund-agent");
const Start = component("start");
const Stranger = component("stranger");

const cases = [
  evalCase({ name: "to-refund", input: "refund me", expected: { route: RefundAgent } }),
  evalCase({ name: "no-route", input: "hello" }),
  evalCase({ name: "unknown-route", input: "x", expected: { route: Stranger } }),
  evalCase({ name: "unhashed", input: "y" }),
];

@EvalSuite(
  asFixture<EvalNodeSuiteOptions>({
    name: "triage-eval-suite",
    target: TriageRouter,
    cases,
  }),
)
class TriageSuite {}

@EvalSuite(
  asFixture<EvalSuiteOptions>({
    name: "flow-eval-suite",
    start: Start,
    cases: [evalCase({ name: "a", input: {} })],
  }),
)
class FlowSuite {}

@EvalSuite(
  asFixture<EvalNodeSuiteOptions>({
    name: "lost-eval-suite",
    target: Stranger,
    cases: [evalCase({ name: "a", input: "" })],
  }),
)
class LostSuite {}

@EvalSuite(
  asFixture<EvalSuiteOptions>({
    name: "route-eval-suite",
    start: Start,
    cases: [evalCase({ name: "routes", input: {}, expected: { route: RefundAgent } })],
  }),
)
class RouteSuite {}

const found = (name: string, suite: FoundEvalSuite["suite"]): FoundEvalSuite =>
  asFixture<FoundEvalSuite>({ name, suite, file: `/project/eval-suites/${name}.eval-suite.ts` });

const graph: GraphRead = {
  workflows: [],
  nameOf: asFixture<GraphRead["nameOf"]>(
    new Map<unknown, string>([
      [TriageRouter, "triage-router"],
      [RefundAgent, "refund-agent"],
    ]),
  ),
};

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const analysisOf = (
  states: Readonly<Record<string, ItemState>>,
  suiteFiles: ReadonlyMap<string, string> = new Map(),
): Analysis =>
  asFixture<Analysis>({
    statuses: Object.entries(states).map(([itemId, state]) => ({ itemId, state, heads: [] })),
    suiteFiles,
  });

describe("eval coverage: the suites of a project", () => {
  const states = {
    "case:triage-eval-suite/to-refund": ItemState.Approved,
    "case:triage-eval-suite/no-route": ItemState.Draft,
    "case:triage-eval-suite/unknown-route": ItemState.Stale,
    "case:flow-eval-suite/a": ItemState.Retired,
    "case:lost-eval-suite/a": ItemState.Forked,
  };
  const read = (hasBaseline: boolean) =>
    suitesOf(
      [
        found("triage-eval-suite", TriageSuite),
        found("flow-eval-suite", FlowSuite),
        found("lost-eval-suite", LostSuite),
      ],
      graph,
      analysisOf(states),
      {
        starts: asFixture<ReadonlyMap<Class, string>>(new Map([[Start, "support-workflow"]])),
        hasBaseline,
      },
    );

  it("a suite of one node targets its node, a suite of a workflow the workflow its start opens", () => {
    const [triage, flow, lost] = read(true);
    expect(triage).toMatchObject({ kind: "node", target: "triage-router" });
    expect(flow).toMatchObject({ kind: "workflow", workflow: "support-workflow" });
    expect(flow?.target).toBeUndefined();
    // a target no workflow holds is a suite of one node that targets nothing
    expect(lost).toMatchObject({ kind: "node" });
    expect(lost?.target).toBeUndefined();
  });

  it("a case is what the ledger says; an item the ledger does not hold or cannot decide satisfies nothing", () => {
    const [triage, flow, lost] = read(true);
    expect(triage?.cases.map((one) => [one.name, one.state])).toEqual([
      ["to-refund", CaseCoverageState.Approved],
      ["no-route", CaseCoverageState.Draft],
      ["unknown-route", CaseCoverageState.Stale],
      ["unhashed", CaseCoverageState.Held],
    ]);
    expect(flow?.cases[0]?.state).toBe(CaseCoverageState.Retired);
    expect(lost?.cases[0]?.state).toBe(CaseCoverageState.Held);
  });

  it("a router suite's case that expects a route specifies the branch to a node the graph holds", () => {
    const [triage] = read(true);
    expect(triage?.cases.map((one) => one.specifiesBranches)).toEqual([
      ["triage-router>refund-agent"],
      undefined,
      undefined,
      undefined,
    ]);
  });

  it("a workflow suite's expected route specifies every router of its workflow and its child workflows that routes there", () => {
    const withChild: GraphRead = {
      ...graph,
      workflows: [
        { name: "support-workflow", children: ["child-workflow"], nodes: [] },
        {
          name: "child-workflow",
          children: [],
          nodes: [
            { name: "triage-router", kind: "router", routes: ["refund-agent", "faq-agent"] },
            { name: "other-router", kind: "router", routes: ["faq-agent"] },
          ],
        },
        {
          name: "elsewhere-workflow",
          children: [],
          nodes: [{ name: "far-router", kind: "router", routes: ["refund-agent"] }],
        },
      ],
    };
    const [suite] = suitesOf(
      [found("route-eval-suite", RouteSuite)],
      withChild,
      analysisOf({ "case:route-eval-suite/routes": ItemState.Approved }),
      {
        starts: asFixture<ReadonlyMap<Class, string>>(new Map([[Start, "support-workflow"]])),
        hasBaseline: true,
      },
    );
    expect(suite?.cases[0]?.specifiesBranches).toEqual(["triage-router>refund-agent"]);
  });

  it("before the first baseline an unsigned case counts, and tells it is unsigned; a signed one does not", () => {
    const [triage] = read(false);
    expect(triage?.cases.map((one) => [one.name, one.state, one.isUnsigned])).toEqual([
      ["to-refund", CaseCoverageState.Approved, undefined],
      ["no-route", CaseCoverageState.Approved, true],
      ["unknown-route", CaseCoverageState.Stale, undefined],
      ["unhashed", CaseCoverageState.Held, undefined],
    ]);
  });

  it("a drafts file beside a suite is listed with its counts; one that cannot be read is not", () => {
    const dir = mkdtempSync(join(tmpdir(), "agboss-coverage-drafts-"));
    folders.push(dir);
    writeFileSync(
      join(dir, "triage-eval-suite.eval-drafts.json"),
      JSON.stringify({
        kind: "agboss.eval-drafts",
        drafts: [{ needs: [] }, { needs: ["input"] }],
        unresolved: [{ what: "route faq-agent", reason: "no recorded run reaches it" }],
      }),
    );
    writeFileSync(join(dir, "flow-eval-suite.eval-drafts.json"), "{ not json");
    const files = new Map([
      ["triage-eval-suite", join(dir, "triage.eval-suite.ts")],
      ["flow-eval-suite", join(dir, "flow.eval-suite.ts")],
    ]);
    const [triage, flow, lost] = suitesOf(
      [
        found("triage-eval-suite", TriageSuite),
        found("flow-eval-suite", FlowSuite),
        found("lost-eval-suite", LostSuite),
      ],
      graph,
      analysisOf(states, files),
      { starts: asFixture<ReadonlyMap<Class, string>>(new Map()), hasBaseline: true },
    );
    expect(triage?.draftFile).toEqual({ drafts: 2, unresolved: 1 });
    expect(flow?.draftFile).toBeUndefined();
    expect(lost?.draftFile).toBeUndefined();
  });
});
