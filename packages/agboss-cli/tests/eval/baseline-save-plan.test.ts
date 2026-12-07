/**
 * #864, #1467: what a save reads before it plans — the baseline already at the file, the surfaces and the runtime the
 * run was measured on, and the application's digest only for a run of the whole application.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EvalBudgetLimit, EvalStopReason, EvalTier, type EvalRunReport } from "@agboss/core/eval";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { CommandContext } from "../../src/cli/context.js";
import { baselineOf, caseOf, sectionOf } from "./baseline-fixtures.js";

const mocks = vi.hoisted(() => ({
  collectSurfaces: vi.fn(),
  trustGateOf: vi.fn(),
  runtimeIdentityOf: vi.fn(),
  planSaveOf: vi.fn(),
}));
vi.mock("../../src/eval/surfaces-cli.js", () => ({ collectSurfaces: mocks.collectSurfaces }));
vi.mock("../../src/eval/baseline-gate.js", () => ({ trustGateOf: mocks.trustGateOf }));
vi.mock("../../src/eval/runtime-identity.js", () => ({
  runtimeIdentityOf: mocks.runtimeIdentityOf,
}));
vi.mock("../../src/eval/baseline-plan.js", () => ({ planSaveOf: mocks.planSaveOf }));

const { existingBaselineOf, savePlanOf } = await import("../../src/eval/baseline-save.js");

const dir = mkdtempSync(join(tmpdir(), "agboss-save-plan-"));
const context = (values: Record<string, unknown> = {}): CommandContext =>
  asFixture<CommandContext>({ values, io: { cwd: dir } });
const put = (name: string, text: string): string => {
  mkdirSync(join(dir, name, ".."), { recursive: true });
  writeFileSync(join(dir, name), text);
  return name;
};

describe("existingBaselineOf", () => {
  it("is none for a file that is not there", () => {
    expect(existingBaselineOf(context(), "no-such.baseline.json")).toBeUndefined();
  });

  it("refuses a file that is not JSON, naming the file", () => {
    put("broken.json", "{ nope");

    expect(() => existingBaselineOf(context(), "broken.json")).toThrow(
      "broken.json is not a run artifact this agboss reads: not JSON",
    );
  });

  it("is none for a run artifact, which a baseline replaces", () => {
    put("run.json", JSON.stringify({ kind: "agboss.eval-run", schemaVersion: 4 }));

    expect(existingBaselineOf(context(), "run.json")).toBeUndefined();
  });

  it("reads a compact baseline as it is", () => {
    const baseline = baselineOf({ core: sectionOf([caseOf("a")]) });
    put("ok.baseline.json", JSON.stringify(baseline));

    expect(existingBaselineOf(context(), "ok.baseline.json")).toEqual(
      JSON.parse(JSON.stringify(baseline)),
    );
  });

  it("refuses a compact baseline that does not read, with the first thing wrong with it", () => {
    const { suite: _suite, ...without } = baselineOf({ core: sectionOf([caseOf("a")]) });
    put("bad.baseline.json", JSON.stringify(without));

    expect(() => existingBaselineOf(context(), "bad.baseline.json")).toThrow(
      /^bad\.baseline\.json is not a run artifact this agboss reads: invalid agboss\.eval-baseline: .+/u,
    );
  });
});

describe("savePlanOf", () => {
  const report = asFixture<EvalRunReport>({
    suite: "s",
    cases: [{ name: "a", passHatK: true }],
  });
  const planned = { baseline: { marker: "planned" } };

  beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset();
    mocks.collectSurfaces.mockResolvedValue({
      surfaces: new Map([["case:s/a", { itemId: "case:s/a", hash: "h1" }]]),
      root: "/project",
      projectPolicy: "policy-1",
      applicationDigestOf: () => "app-digest",
      targetIdentityOf: () => Promise.resolve({ digest: "target-digest", unpinned: {} }),
    });
    mocks.trustGateOf.mockReturnValue({ blocking: ["b"], notes: ["n"], ledger: undefined });
    mocks.runtimeIdentityOf.mockReturnValue({ coreVersion: "9" });
    mocks.planSaveOf.mockReturnValue(planned);
  });

  it("is the refusal alone, with no file read, for a run that is no baseline", async () => {
    const cut = asFixture<EvalRunReport>({
      suite: "s",
      cases: [{ name: "a", stopReason: EvalStopReason.BudgetExceeded }],
      budget: { exceeded: EvalBudgetLimit.Spend },
      summary: { executedRuns: 1, plannedRuns: 2, skippedRuns: 1 },
    });

    const plan = await savePlanOf(context(), { report: cut, tier: EvalTier.Full, asked: "x.json" });

    expect(plan).toMatchObject({ file: "x.json", notes: [] });
    expect(plan.failure?.code).toBe("eval.budget-exceeded");
    expect(mocks.collectSurfaces).not.toHaveBeenCalled();
    expect(mocks.planSaveOf).not.toHaveBeenCalled();
  });

  it("plans over what the gate and the surfaces say, for the file asked or the suite's own", async () => {
    const asked = await savePlanOf(context(), { report, tier: EvalTier.Core, asked: "mine.json" });
    const own = await savePlanOf(context(), { report, tier: EvalTier.Core, asked: "" });

    expect(asked).toEqual({ file: "mine.json", notes: ["n"], ...planned });
    expect(own.file).toBe(join("eval-suites", "baselines", "s.baseline.json"));
    expect(mocks.collectSurfaces).toHaveBeenCalledWith(expect.anything(), { suite: "s" });
    expect(mocks.planSaveOf).toHaveBeenCalledWith(
      expect.objectContaining({
        report,
        tier: EvalTier.Core,
        existing: undefined,
        surfaces: { "case:s/a": "h1" },
        blocking: ["b"],
        ledger: undefined,
        waivers: [],
      }),
    );
  });

  it("asks the gate about the cases that ran, and whether a baseline is already there", async () => {
    put("there.baseline.json", JSON.stringify(baselineOf({ core: sectionOf([caseOf("a")]) })));

    await savePlanOf(context(), { report, tier: EvalTier.Core, asked: "there.baseline.json" });
    await savePlanOf(context(), { report, tier: EvalTier.Core, asked: "missing.baseline.json" });

    const [first, second] = mocks.trustGateOf.mock.calls.map((call) => call[2] as unknown);
    expect(first).toMatchObject({ name: "s", ran: ["a"], hasBaseline: true });
    expect(second).toMatchObject({ name: "s", ran: ["a"], hasBaseline: false });
    expect(mocks.trustGateOf.mock.calls[0]?.[1]).toBe("/project");
  });

  it("records the runtime, the project's policy and — for the whole application — its digest", async () => {
    await savePlanOf(context(), { report, tier: EvalTier.Core, asked: "a.json" });

    expect(mocks.runtimeIdentityOf).toHaveBeenCalledWith("/project");
    expect(mocks.planSaveOf.mock.calls[0]?.[0].runtime).toEqual({
      coreVersion: "9",
      projectPolicy: "policy-1",
      applicationDigest: "app-digest",
    });
  });

  const target = { name: "n", kind: "agent" };
  const node = asFixture<EvalRunReport>({
    suite: "s",
    cases: [],
    target: asFixture<EvalRunReport["target"]>(target),
  });

  it("records the target's digest, and not the application's, for a suite of one node (decision 145)", async () => {
    await savePlanOf(context(), { report: node, tier: EvalTier.Core, asked: "a.json" });

    expect(mocks.planSaveOf.mock.calls[0]?.[0].runtime).toStrictEqual({
      coreVersion: "9",
      projectPolicy: "policy-1",
      targetDigest: "target-digest",
    });
  });

  it("records the application's digest, and not the target's, for a workflow suite", async () => {
    const identityOf = vi.fn();
    mocks.collectSurfaces.mockResolvedValue({
      surfaces: new Map(),
      root: "/project",
      projectPolicy: "policy-1",
      applicationDigestOf: () => "app-digest",
      targetIdentityOf: identityOf,
    });
    await savePlanOf(context(), { report, tier: EvalTier.Core, asked: "a.json" });

    expect(mocks.planSaveOf.mock.calls[0]?.[0].runtime).toStrictEqual({
      coreVersion: "9",
      projectPolicy: "policy-1",
      applicationDigest: "app-digest",
    });
    expect(identityOf).not.toHaveBeenCalled();
  });

  it("leaves the digest out when the application has none, and when the target cannot be pinned: such a baseline is read as changed", async () => {
    for (const identity of [undefined, { unpinned: { "rag:Kb": "no version" } }]) {
      mocks.planSaveOf.mockClear();
      mocks.collectSurfaces.mockResolvedValue({
        surfaces: new Map(),
        root: "/project",
        projectPolicy: "policy-1",
        applicationDigestOf: () => undefined,
        targetIdentityOf: () => Promise.resolve(identity),
      });
      await savePlanOf(context(), { report: node, tier: EvalTier.Core, asked: "a.json" });
      await savePlanOf(context(), { report, tier: EvalTier.Core, asked: "a.json" });

      for (const call of mocks.planSaveOf.mock.calls)
        expect(call[0].runtime).toStrictEqual({ coreVersion: "9", projectPolicy: "policy-1" });
    }
  });
});
