/**
 * #867, decision 130: the blind-node check at the end of the `gate run` eval stage — which evidence it hands to the
 * coverage (fresh reports for the suites the stage ran, baselines for the rest, the baselines of the ran ones as what
 * they are compared with), when it is asked for, and the failure it comes to.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EvalRunReport } from "@agboss/core/eval";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import {
  NodeState,
  type EvalCoverageReport,
  type SuiteEvidence,
} from "../../src/eval/node-coverage/model.js";
import type { CommandContext } from "../../src/cli/context.js";
import type { GatesPolicy } from "../../src/cli/gates-policy.js";

const mocks = {
  baselineEvidenceOf: vi.fn(),
  evidenceOfReport: vi.fn(),
  projectCoverageOf: vi.fn(),
};
vi.mock("../../src/eval/node-coverage/sources.js", () => ({
  baselineEvidenceOf: (...args: unknown[]) => mocks.baselineEvidenceOf(...args) as unknown,
}));
vi.mock("../../src/eval/node-coverage/evidence.js", () => ({
  evidenceOfReport: (...args: unknown[]) => mocks.evidenceOfReport(...args) as unknown,
}));
vi.mock("../../src/cli/check-coverage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/cli/check-coverage.js")>()),
  projectCoverageOf: (...args: unknown[]) => mocks.projectCoverageOf(...args) as unknown,
}));

const { blindNodesOf, evidenceOfStage } = await import("../../src/cli/gate-eval-blind.js");

const said: string[] = [];
const context = asFixture<CommandContext>({ say: (line: string) => said.push(line) });
const policyOf = (parts: Record<string, unknown>): GatesPolicy => asFixture<GatesPolicy>(parts);
const reportOf = (suite: string): EvalRunReport => asFixture<EvalRunReport>({ suite });
const baseline = (suite: string): SuiteEvidence => ({
  suite,
  source: "baseline",
  file: `${suite}.baseline.json`,
  cases: {},
});
const coverageOf = (blind: readonly string[]): EvalCoverageReport =>
  asFixture<EvalCoverageReport>({
    nodes: [
      { node: "ok", state: NodeState.Verified, isBlind: false },
      ...blind.map((node) => ({ node, state: NodeState.NotRun, isBlind: true })),
    ],
  });

beforeEach(() => {
  said.length = 0;
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.baselineEvidenceOf.mockImplementation((_context: unknown, suite: string) =>
    suite === "none" ? undefined : baseline(suite),
  );
  mocks.evidenceOfReport.mockImplementation((one: EvalRunReport) => ({ [one.suite]: "cases" }));
});

describe("the evidence of the stage", () => {
  it("is the fresh report of a suite the stage ran, the baseline of one it did not, and the ran ones' baselines as what to compare with", () => {
    const found = evidenceOfStage(context, [reportOf("a"), reportOf("x")], ["a", "b", "none"]);

    expect(found.evidence).toEqual([
      { suite: "a", source: "run-artifact", file: "gate run eval stage", cases: { a: "cases" } },
      baseline("b"),
    ]);
    expect(found.previous).toEqual([baseline("a")]);
  });

  it("has no baseline of a suite that has none, and no fresh evidence of a report of another suite", () => {
    const found = evidenceOfStage(context, [reportOf("none")], ["none", "b"]);

    expect(found.evidence.map((one) => [one.suite, one.source])).toEqual([
      ["none", "run-artifact"],
      ["b", "baseline"],
    ]);
    expect(found.previous).toEqual([]);
  });
});

describe("the check at the end of the stage", () => {
  const on = policyOf({ eval: { noBlindNodes: true } });

  it("is not made unless the policy asks for it", async () => {
    expect(await blindNodesOf(context, "release", policyOf({}), [])).toBeUndefined();
    expect(mocks.projectCoverageOf).not.toHaveBeenCalled();
  });

  it("reads the coverage over the stage's evidence, and passes when no node is blind", async () => {
    mocks.projectCoverageOf.mockImplementation(
      (_context: unknown, evidence: (s: string[]) => unknown) => {
        expect(evidence(["b"])).toEqual({ evidence: [baseline("b")], previous: [] });
        return Promise.resolve(coverageOf([]));
      },
    );

    expect(await blindNodesOf(context, "release", on, [])).toBeUndefined();
    expect(said).toEqual([]);
  });

  it("names the blind nodes under gates.yaml and fails with the gate's exit code", async () => {
    mocks.projectCoverageOf.mockResolvedValue(coverageOf(["lookup-agent"]));

    const failure = await blindNodesOf(context, "release", on, []);

    expect(failure?.code).toBe("eval.blind-nodes");
    expect(failure?.kind).toBe("gate");
    expect(failure?.message).toBe(
      "1 gate problem(s): the eval stage left nodes without approved live semantic coverage (gates.yaml eval.noBlindNodes)",
    );
    expect(said.join("\n")).toContain("gates.yaml");
    expect(said.join("\n")).toContain("lookup-agent (not-run)");
  });
});
