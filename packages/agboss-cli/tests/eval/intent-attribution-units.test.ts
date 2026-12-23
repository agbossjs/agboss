/**
 * #1449: why a failed approved case failed — said in the run report, decided by the ledger and the files, never by the failing
 * case. Each rule is read on facts made by hand: the ledger's heads, the intent change files, the baseline's section.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ChangeKind, ExpectationChange, ItemState } from "@agboss/core/internal";
import { FailureAttribution, type CorrelatedProvider, type EvalRunReport } from "@agboss/core/eval";
import type { CommandContext, OptionValues } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

const { mocks, lazy } = vi.hoisted(() => {
  const mocks = {
    attributeFailure: vi.fn(),
    semanticMovesOf: vi.fn(),
    affectedReasonsOf: vi.fn(),
    analyse: vi.fn(),
    baseRefOf: vi.fn(),
    textAtRef: vi.fn(),
    driftOfFailed: vi.fn(),
    runtimeIdentityOf: vi.fn(),
    rootOf: vi.fn(),
    trustPathsOf: vi.fn(),
    applicationPathOf: vi.fn(),
  };
  const lazy =
    (name: keyof typeof mocks) =>
    (...args: unknown[]) =>
      mocks[name](...args) as unknown;
  return { mocks, lazy };
});
vi.mock("@agboss/core/internal", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@agboss/core/internal")>()),
  attributeFailure: lazy("attributeFailure"),
  semanticMovesOf: lazy("semanticMovesOf"),
}));
vi.mock("../../src/eval/affected.js", () => ({ affectedReasonsOf: lazy("affectedReasonsOf") }));
vi.mock("../../src/eval/approve-analysis.js", () => ({ analyse: lazy("analyse") }));
vi.mock("../../src/eval/baseline-presence.js", () => ({
  baseRefOf: lazy("baseRefOf"),
  textAtRef: lazy("textAtRef"),
}));
vi.mock("../../src/eval/drift-cli.js", () => ({ driftOfFailed: lazy("driftOfFailed") }));
vi.mock("../../src/eval/runtime-identity.js", () => ({
  runtimeIdentityOf: lazy("runtimeIdentityOf"),
}));
vi.mock("../../src/eval/surfaces-cli.js", () => ({ rootOf: lazy("rootOf") }));
vi.mock("../../src/eval/trust-store.js", () => ({ trustPathsOf: lazy("trustPathsOf") }));
vi.mock("../../src/cli/application-path.js", () => ({
  applicationPathOf: lazy("applicationPathOf"),
}));

const {
  attributedOf,
  attributionsFor,
  baseBatchesOf,
  draftsOf,
  expectationOf,
  isRewriteInThisChange,
  isTold,
  lineOf,
  manifestChangedOf,
} = await import("../../src/eval/intent-attribution.js");

const contextOf = (values: OptionValues = {}): CommandContext =>
  asFixture<CommandContext>({ command: "eval run", values, io: { cwd: "/p", env: {} } });
type Analysis = Parameters<typeof draftsOf>[0];
type Status = Parameters<typeof expectationOf>[1];
type Report = EvalRunReport;
type Section = Parameters<typeof manifestChangedOf>[2];

const ATTRIBUTION = { kind: "attributed-kind" };

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.attributeFailure.mockReturnValue(ATTRIBUTION);
  mocks.rootOf.mockReturnValue("/p");
  mocks.applicationPathOf.mockReturnValue({ file: "/p/src/app.ts" });
  mocks.trustPathsOf.mockReturnValue({ signers: "/p/none-signers", ledger: "/p/none-ledger" });
  mocks.runtimeIdentityOf.mockReturnValue({ coreVersion: "1.2.3" });
  mocks.affectedReasonsOf.mockReturnValue([]);
});

describe("a failed case's line", () => {
  it("names the case and what failed it, or says it is unattributed", () => {
    expect(
      lineOf(
        "refund",
        asFixture<Parameters<typeof lineOf>[1]>({ kind: FailureAttribution.RegressionDetected }),
      ),
    ).toBe(`  refund: ${FailureAttribution.RegressionDetected}`);
    expect(lineOf("refund", asFixture({}))).toBe("  refund: unattributed");
  });

  it("says that drafts nobody signed cover the case's cohort, and that this passes no gate", () => {
    expect(
      lineOf(
        "refund",
        asFixture<Parameters<typeof lineOf>[1]>({
          kind: FailureAttribution.RegressionDetected,
          intentDriftSuspected: {
            intentChangeIds: ["intent-change:desk/a", "intent-change:desk/b"],
          },
        }),
      ),
    ).toBe(
      `  refund: ${FailureAttribution.RegressionDetected}; intentDriftSuspected — intent-change:desk/a, intent-change:desk/b (drafts, nobody signed them) cover its cohort: the right next step may be an intent change rather than a fix; this passes no gate`,
    );
  });
});

describe("the drafts of a workflow", () => {
  const intent = (workflow: string) => ({ intent: { workflow, statement: "s" }, hash: "h" });
  const found = asFixture<Analysis>({
    intentFiles: {
      intents: new Map([
        ["intent-change:w/draft", intent("w")],
        ["intent-change:w/unknown", intent("w")],
        ["intent-change:w/approved", intent("w")],
        ["intent-change:w/stale", intent("w")],
        ["intent-change:other/draft", intent("other")],
      ]),
    },
    statuses: [
      { itemId: "intent-change:w/draft", state: ItemState.Draft },
      { itemId: "intent-change:w/approved", state: ItemState.Approved },
      { itemId: "intent-change:w/stale", state: ItemState.Stale },
      { itemId: "intent-change:other/draft", state: ItemState.Draft },
    ],
  });

  it("are the intent change files of the workflow that nobody signed: a draft, or one the ledger does not know", () => {
    expect(draftsOf(found, "w")).toEqual([
      { id: "intent-change:w/draft", intent: { workflow: "w", statement: "s" } },
      { id: "intent-change:w/unknown", intent: { workflow: "w", statement: "s" } },
    ]);
    expect(draftsOf(found, "other")).toEqual([
      { id: "intent-change:other/draft", intent: { workflow: "other", statement: "s" } },
    ]);
    expect(draftsOf(found, "nobody")).toEqual([]);
  });
});

describe("a rewrite signed in this change set", () => {
  const head = (changeKind: ChangeKind, intentChangeId: string | undefined, batchId = "b2") =>
    asFixture<Parameters<typeof isRewriteInThisChange>[0]>({
      entry: { changeKind, intentChangeId },
      batch: { batchId },
    });

  it("is a semantic change signed under an intent change that the base branch's ledger does not hold", () => {
    const base = new Set(["b1"]);

    expect(isRewriteInThisChange(head(ChangeKind.Semantic, "intent-change:w/i"), base)).toBe(true);
    expect(isRewriteInThisChange(head(ChangeKind.Semantic, "intent-change:w/i", "b1"), base)).toBe(
      false,
    );
    expect(isRewriteInThisChange(head(ChangeKind.Semantic, undefined), base)).toBe(false);
    expect(isRewriteInThisChange(head(ChangeKind.Calibration, "intent-change:w/i"), base)).toBe(
      false,
    );
    expect(isRewriteInThisChange(head(ChangeKind.Structural, "intent-change:w/i"), base)).toBe(
      false,
    );
  });

  it("is every such approval where there is no base: each counts as part of the change", () => {
    expect(isRewriteInThisChange(head(ChangeKind.Semantic, "intent-change:w/i"), undefined)).toBe(
      true,
    );
    expect(isRewriteInThisChange(head(ChangeKind.Semantic, undefined), undefined)).toBe(false);
  });
});

describe("what happened to a case's expectation", () => {
  const status = (
    state: ItemState,
    heads: unknown[] = [
      {
        entry: { parts: { old: "1" }, changeKind: ChangeKind.Semantic, intentChangeId: "i" },
        batch: { batchId: "b2" },
      },
    ],
  ): Status => asFixture<Status>({ itemId: "case:s/a", state, heads });
  const found = asFixture<Analysis>({ surfaces: new Map([["case:s/a", { parts: { now: "2" } }]]) });

  it("is none for a case that has no approval or no surface now", () => {
    expect(expectationOf(found, status(ItemState.Stale, []), undefined)).toBeUndefined();
    expect(
      expectationOf(
        asFixture<Analysis>({ surfaces: new Map() }),
        status(ItemState.Stale),
        undefined,
      ),
    ).toBeUndefined();
  });

  it("is none for a case in a state that says nothing of its expectation", () => {
    for (const state of [ItemState.Draft, ItemState.Retired, ItemState.Orphaned, ItemState.Forked])
      expect(expectationOf(found, status(state), undefined), state).toBeUndefined();
  });

  it("is, for a stale case, rewritten without a signature where what it expects moved, and unchanged where nothing semantic did", () => {
    mocks.semanticMovesOf.mockReturnValue(["expect"]);
    expect(expectationOf(found, status(ItemState.Stale), undefined)).toBe(
      ExpectationChange.RewrittenUnsigned,
    );
    mocks.semanticMovesOf.mockReturnValue([]);
    expect(expectationOf(found, status(ItemState.Stale), undefined)).toBe(
      ExpectationChange.Unchanged,
    );
    mocks.semanticMovesOf.mockReturnValue(undefined);
    expect(expectationOf(found, status(ItemState.Stale), undefined)).toBe(
      ExpectationChange.RewrittenUnsigned,
    );
    expect(mocks.semanticMovesOf).toHaveBeenCalledWith("case", { old: "1" }, { now: "2" });
  });

  it("is, for an approved case, rewritten under an intent where its approval is part of this change, and unchanged otherwise", () => {
    expect(expectationOf(found, status(ItemState.Approved), undefined)).toBe(
      ExpectationChange.RewrittenUnderIntent,
    );
    expect(expectationOf(found, status(ItemState.Approved), new Set(["b2"]))).toBe(
      ExpectationChange.Unchanged,
    );
    expect(expectationOf(found, status(ItemState.Approved), new Set(["b1"]))).toBe(
      ExpectationChange.RewrittenUnderIntent,
    );
  });
});

describe("the batches the base branch's ledger holds", () => {
  const batch = (id: string) => JSON.stringify({ batchId: id, signature: "s", entries: [] });

  it("are the ids of its batches, read from the file the project's ledger is at the base", () => {
    mocks.textAtRef.mockReturnValue(`${batch("b1")}\n${batch("b2")}\n`);
    const found = asFixture<Analysis>({ trust: { paths: { ledger: "/p/eval/approvals.jsonl" } } });

    const batches = baseBatchesOf(contextOf(), found, "origin/main");

    expect([...(batches ?? [])]).toEqual(["b1", "b2"]);
    expect(mocks.textAtRef).toHaveBeenCalledWith("/p", "origin/main", "/p/eval/approvals.jsonl");
  });

  it("are none without --base, and none where the base has no ledger", () => {
    const found = asFixture<Analysis>({ trust: { paths: { ledger: "/p/l" } } });

    expect(baseBatchesOf(contextOf(), found, undefined)).toBeUndefined();
    expect(mocks.textAtRef).not.toHaveBeenCalled();
    mocks.textAtRef.mockReturnValue(undefined);
    expect(baseBatchesOf(contextOf(), found, "origin/main")).toBeUndefined();
    mocks.textAtRef.mockReturnValue("");
    expect([...(baseBatchesOf(contextOf(), found, "origin/main") ?? ["x"])]).toEqual([]);
  });
});

describe("whether a manifest changed", () => {
  const report = asFixture<Report>({ suite: "s", workflow: { name: "w" }, target: undefined });
  const found = asFixture<Analysis>({
    root: "/p",
    projectPolicy: "policy-hash",
    applicationDigestOf: () => "app-digest",
    surfaces: new Map([
      ["suite-policy:s", { itemId: "suite-policy:s", hash: "sp" }],
      ["suite-policy:other", { itemId: "suite-policy:other", hash: "so" }],
      ["judge:j", { itemId: "judge:j", hash: "jh" }],
      ["case:s/a", { itemId: "case:s/a", hash: "ca" }],
    ]),
  });
  const section = asFixture<NonNullable<Section>>({
    surfaces: { "case:s/a": "old", "suite-policy:s": "old-sp", "judge:j": "old-j" },
    other: "kept",
  });

  it("is true for a baseline that kept no section: what the suite ran on is unrecorded", () => {
    expect(manifestChangedOf(found, report, undefined)).toBe(true);
    expect(mocks.affectedReasonsOf).not.toHaveBeenCalled();
  });

  it("holds the suite's policy, the judges and the runtime to what the section recorded, cases left out", () => {
    manifestChangedOf(found, report, section);

    expect(mocks.affectedReasonsOf).toHaveBeenCalledWith(
      {
        surfaces: { "suite-policy:s": "sp", "judge:j": "jh" },
        incomplete: [],
        missing: [],
        runtime: {
          coreVersion: "1.2.3",
          projectPolicy: "policy-hash",
          applicationDigest: "app-digest",
        },
      },
      {
        kind: "found",
        section: { surfaces: { "suite-policy:s": "old-sp", "judge:j": "old-j" }, other: "kept" },
      },
    );
    expect(mocks.runtimeIdentityOf).toHaveBeenCalledWith("/p");
  });

  it("names the application's digest only for a workflow suite: a suite of one node runs the node alone", () => {
    manifestChangedOf(found, asFixture<Report>({ suite: "s", target: { node: "n" } }), section);
    const nodeRuntime = (mocks.affectedReasonsOf.mock.calls[0]?.[0] as { runtime: object }).runtime;

    expect(nodeRuntime).toEqual({ coreVersion: "1.2.3", projectPolicy: "policy-hash" });
    expect("applicationDigest" in nodeRuntime).toBe(false);
    mocks.affectedReasonsOf.mockClear();
    manifestChangedOf(
      asFixture<Analysis>({ ...found, applicationDigestOf: () => undefined }),
      report,
      section,
    );
    expect(
      "applicationDigest" in
        (mocks.affectedReasonsOf.mock.calls[0]?.[0] as { runtime: object }).runtime,
    ).toBe(false);
  });

  it("names the target's digest for a suite of one node, and a target that cannot be pinned as the reason (decision 145)", () => {
    const node = asFixture<Report>({ suite: "s", target: { node: "n" } });
    mocks.affectedReasonsOf.mockReturnValue([]);

    manifestChangedOf(found, node, section, { digest: "t1", unpinned: {} });
    manifestChangedOf(found, node, section, { unpinned: { "rag:Kb": "no version" } });
    manifestChangedOf(found, node, section);
    const [withDigest, unpinned, none] = mocks.affectedReasonsOf.mock.calls.map(
      ([standing]) => standing as { runtime: object; targetUnpinned?: string[] },
    );

    expect(withDigest?.runtime).toEqual({
      coreVersion: "1.2.3",
      projectPolicy: "policy-hash",
      targetDigest: "t1",
    });
    expect(withDigest).not.toHaveProperty("targetUnpinned");
    expect(unpinned?.runtime).toEqual({ coreVersion: "1.2.3", projectPolicy: "policy-hash" });
    expect(unpinned?.targetUnpinned).toEqual(["rag:Kb"]);
    expect(none).not.toHaveProperty("targetUnpinned");
  });

  it("is true for a runtime that changed or was never recorded, a rescore a pending change asks for, a surface that is not a case's", () => {
    for (const reasons of [
      [{ code: "runtime-changed" }],
      [{ code: "runtime-unrecorded" }],
      [{ code: "target-unpinned", parts: ["rag:Kb"] }],
      [{ code: "pending-rescore" }],
      [{ code: "surface-changed", itemId: "judge:j" }],
      [{ code: "surface-changed", itemId: "suite-policy:s" }],
      [{ code: "case-added", itemId: "case:s/b" }, { code: "runtime-changed" }],
    ]) {
      mocks.affectedReasonsOf.mockReturnValue(reasons);

      expect(manifestChangedOf(found, report, section), JSON.stringify(reasons)).toBe(true);
    }
  });

  it("is false where the section holds, or only a case moved", () => {
    for (const reasons of [
      [],
      [{ code: "surface-changed", itemId: "case:s/a" }],
      [{ code: "case-added", itemId: "case:s/b" }],
      [{ code: "no-baseline" }],
    ]) {
      mocks.affectedReasonsOf.mockReturnValue(reasons);

      expect(manifestChangedOf(found, report, section), JSON.stringify(reasons)).toBe(false);
    }
  });
});

describe("the attribution of each failed approved case", () => {
  const caseOf = (name: string, parts: Record<string, unknown> = {}) => ({
    name,
    passHatK: false,
    ...parts,
  });
  const report = (...cases: unknown[]) =>
    asFixture<Report>({ suite: "s", workflow: { name: "w" }, cases });
  const approved = (name: string): Status =>
    asFixture<Status>({
      itemId: `case:s/${name}`,
      state: ItemState.Approved,
      heads: [{ entry: { changeKind: ChangeKind.Calibration }, batch: { batchId: "b" } }],
    });
  const found = (statuses: Status[], cohorts: Record<string, string[]> = {}) =>
    asFixture<Analysis>({
      statuses,
      surfaces: new Map(
        statuses.map((one) => [one.itemId, { itemId: one.itemId, hash: "h", parts: {} }]),
      ),
      cohorts: new Map(Object.entries(cohorts)),
      nodes: new Map(),
      intentFiles: { intents: new Map() },
      root: "/p",
      projectPolicy: "p",
      applicationDigestOf: () => undefined,
    });

  it("is made for a case that failed every run and has an approval, from what is signed: the drift, the expectation, the cohorts and the drafts", () => {
    mocks.driftOfFailed.mockReturnValue("drift-kind");

    const out = attributionsFor(
      found([approved("a")], { "case:s/a": ["region:eu"] }),
      report(caseOf("a")),
      undefined,
      undefined,
      [asFixture<CorrelatedProvider>({ provider: "p" })],
    );

    expect([...out]).toEqual([["a", ATTRIBUTION]]);
    expect(mocks.attributeFailure).toHaveBeenCalledWith({
      manifestChanged: true,
      drift: "drift-kind",
      expectation: ExpectationChange.Unchanged,
      cohorts: ["region:eu"],
      itemId: "case:s/a",
      drafts: [],
    });
    expect(mocks.driftOfFailed).toHaveBeenCalledWith(expect.anything(), "a", true, [
      { provider: "p" },
    ]);
  });

  it("takes the case's own cohorts from the run first, then from the project, and every case (*) when none says", () => {
    attributionsFor(
      found([approved("a"), approved("b"), approved("c")], { "case:s/b": ["tier:gold"] }),
      report(caseOf("a", { cohorts: ["run:cohort"] }), caseOf("b"), caseOf("c")),
      undefined,
      undefined,
      [],
    );

    expect(
      mocks.attributeFailure.mock.calls.map((call) => (call[0] as { cohorts: string[] }).cohorts),
    ).toEqual([["run:cohort"], ["tier:gold"], ["*"]]);
  });

  it("leaves out a case that passed or did not fail every run, and one with no approval or no expectation to speak of", () => {
    const out = attributionsFor(
      found([
        approved("failed"),
        approved("passed"),
        approved("flaky"),
        { ...approved("draft"), state: ItemState.Draft },
      ]),
      report(
        caseOf("failed"),
        caseOf("passed", { passHatK: true }),
        caseOf("flaky", { passHatK: undefined }),
        caseOf("draft"),
        caseOf("unsigned"),
      ),
      undefined,
      undefined,
      [],
    );

    expect([...out.keys()]).toEqual(["failed"]);
  });

  it("holds the run to the baseline's section for the manifest, once for all the cases", () => {
    mocks.affectedReasonsOf.mockReturnValue([{ code: "runtime-changed" }]);
    const section = asFixture<NonNullable<Section>>({ surfaces: {} });

    attributionsFor(
      found([approved("a"), approved("b")]),
      report(caseOf("a"), caseOf("b")),
      section,
      undefined,
      [],
    );

    expect(mocks.affectedReasonsOf).toHaveBeenCalledTimes(1);
    expect(
      mocks.attributeFailure.mock.calls.map(
        (call) => (call[0] as { manifestChanged: boolean }).manifestChanged,
      ),
    ).toEqual([true, true]);
  });

  it("hands the drafts of the workflow to the attribution", () => {
    const drafts = asFixture<Analysis>({
      ...found([approved("a")]),
      intentFiles: {
        intents: new Map([["intent-change:w/d", { intent: { workflow: "w" }, hash: "h" }]]),
      },
    });

    attributionsFor(drafts, report(caseOf("a")), undefined, undefined, []);

    expect((mocks.attributeFailure.mock.calls[0]?.[0] as { drafts: unknown[] }).drafts).toEqual([
      { id: "intent-change:w/d", intent: { workflow: "w" } },
    ]);
  });
});

describe("where this is told", () => {
  const rootWith = (files: string[]): string => {
    const root = mkdtempSync(join(tmpdir(), "agboss-intent-told-"));
    for (const file of files) {
      mkdirSync(join(root, file, ".."), { recursive: true });
      writeFileSync(join(root, file), "x");
    }
    return root;
  };

  it("is a project that signs, by a registry or a ledger, or has an intent change; a project that does nothing of it is told nothing", () => {
    const place = (files: string[]) => {
      const root = rootWith(files);
      mocks.rootOf.mockReturnValue(root);
      mocks.trustPathsOf.mockReturnValue({
        signers: join(root, "signers.jsonl"),
        ledger: join(root, "eval", "approvals.jsonl"),
      });
      return isTold(contextOf());
    };

    expect(place([])).toBe(false);
    expect(place(["signers.jsonl"])).toBe(true);
    expect(place(["eval/approvals.jsonl"])).toBe(true);
    expect(place(["eval-suites/intent-changes/w/i.intent.yaml"])).toBe(true);
    expect(mocks.applicationPathOf).toHaveBeenCalled();
  });
});

describe("the run with each failed approved case's attribution", () => {
  const caseOf = (name: string, passHatK: boolean | undefined = false) => ({ name, passHatK });
  const report = (...cases: unknown[]) =>
    asFixture<Report>({ suite: "s", workflow: { name: "w" }, cases });
  const told = () => {
    const root = mkdtempSync(join(tmpdir(), "agboss-intent-told-"));
    writeFileSync(join(root, "signers.jsonl"), "x");
    mocks.rootOf.mockReturnValue(root);
    mocks.trustPathsOf.mockReturnValue({
      signers: join(root, "signers.jsonl"),
      ledger: join(root, "l"),
    });
  };
  const analysis = () =>
    asFixture<Analysis>({
      statuses: [
        {
          itemId: "case:s/a",
          state: ItemState.Approved,
          heads: [{ entry: { changeKind: ChangeKind.Calibration }, batch: { batchId: "b" } }],
        },
      ],
      surfaces: new Map([["case:s/a", { parts: {} }]]),
      cohorts: new Map(),
      nodes: new Map(),
      intentFiles: { intents: new Map() },
      trust: { paths: { ledger: "/p/l" } },
      root: "/p",
      projectPolicy: "p",
      applicationDigestOf: () => undefined,
    });

  it("is the run itself, with no line, where nothing failed every run", async () => {
    told();
    const run = report(caseOf("a", true), { name: "b" });

    expect(await attributedOf(contextOf(), run, undefined)).toEqual({ report: run, lines: [] });
    expect(mocks.analyse).not.toHaveBeenCalled();
  });

  it("is the run itself, with no line, where the project signs nothing and has no intent change", async () => {
    mocks.rootOf.mockReturnValue(mkdtempSync(join(tmpdir(), "agboss-intent-none-")));
    mocks.trustPathsOf.mockReturnValue({ signers: "/nope/s", ledger: "/nope/l" });
    const run = report(caseOf("a"));

    expect(await attributedOf(contextOf(), run, undefined)).toEqual({ report: run, lines: [] });
    expect(mocks.analyse).not.toHaveBeenCalled();
  });

  it("says that the failures were not attributed where a surface cannot be hashed; any other failure is not swallowed", async () => {
    told();
    mocks.analyse.mockRejectedValueOnce(
      new CliError("language", "eval.surface-uncanonical", "judge:j cannot be hashed"),
    );
    const run = report(caseOf("a"));

    expect(await attributedOf(contextOf(), run, undefined)).toEqual({
      report: run,
      lines: ["failures not attributed: judge:j cannot be hashed"],
    });
    mocks.analyse.mockRejectedValueOnce(new CliError("language", "eval.other", "x"));
    await expect(attributedOf(contextOf(), run, undefined)).rejects.toThrow("x");
    mocks.analyse.mockRejectedValueOnce(new Error("boom"));
    await expect(attributedOf(contextOf(), run, undefined)).rejects.toThrow("boom");
  });

  it("puts each attribution in the report of its case and says so in lines, the cases that passed left alone", async () => {
    told();
    mocks.analyse.mockResolvedValue(analysis());
    mocks.baseRefOf.mockReturnValue(undefined);
    const passed = caseOf("p", true);
    const run = report(caseOf("a"), passed);

    const result = await attributedOf(contextOf(), run, undefined, []);

    expect(result.report).toEqual({
      ...run,
      cases: [{ ...caseOf("a"), attribution: ATTRIBUTION }, passed],
    });
    expect(result.report.cases[1]).toBe(passed);
    expect(result.lines).toEqual(["failed approved cases:", "  a: attributed-kind"]);
    expect(mocks.analyse).toHaveBeenCalledWith(expect.anything(), "eval run");
    expect(mocks.baseRefOf).toHaveBeenCalledWith(expect.anything(), "eval run");
  });

  it("reads the identity of the target of a suite of one node, and of no workflow suite, for what the case's manifest is held to (decision 145)", async () => {
    told();
    mocks.baseRefOf.mockReturnValue(undefined);
    const identityOf = vi.fn().mockResolvedValue({ digest: "t1", unpinned: {} });
    const withIdentity = asFixture<Analysis>({
      ...analysis(),
      surfaces: new Map([["case:s/a", { itemId: "case:s/a", hash: "h", parts: {} }]]),
      targetIdentityOf: identityOf,
    });
    mocks.analyse.mockResolvedValue(withIdentity);
    const section = asFixture<NonNullable<Section>>({ surfaces: {} });

    await attributedOf(
      contextOf(),
      asFixture<Report>({
        suite: "s",
        target: { node: "n" },
        workflow: { name: "w" },
        cases: [{ name: "a", passHatK: false }],
      }),
      section,
    );
    await attributedOf(contextOf(), report(caseOf("a")), section);

    expect(identityOf).toHaveBeenCalledExactlyOnceWith("s");
    const [node, workflow] = mocks.affectedReasonsOf.mock.calls.map(
      ([standing]) => (standing as { runtime: object }).runtime,
    );
    expect(node).toHaveProperty("targetDigest", "t1");
    expect(workflow).not.toHaveProperty("targetDigest");
  });

  it("takes no provider as correlated where none is given: the drift of a failed case is told on the case alone", async () => {
    told();
    mocks.analyse.mockResolvedValue(analysis());
    mocks.baseRefOf.mockReturnValue(undefined);

    await attributedOf(contextOf(), report(caseOf("a")), undefined);

    expect(mocks.driftOfFailed.mock.calls[0]?.[3]).toStrictEqual([]);
  });

  it("is the run itself where none of the failed cases is an approved one", async () => {
    told();
    mocks.analyse.mockResolvedValue({ ...analysis(), statuses: [] });
    mocks.baseRefOf.mockReturnValue(undefined);
    const run = report(caseOf("a"));

    expect(await attributedOf(contextOf(), run, undefined)).toEqual({ report: run, lines: [] });
  });

  it("holds the approvals to the base branch's ledger when --base names one", async () => {
    told();
    mocks.analyse.mockResolvedValue({
      ...analysis(),
      statuses: [
        {
          itemId: "case:s/a",
          state: ItemState.Approved,
          heads: [
            {
              entry: { changeKind: ChangeKind.Semantic, intentChangeId: "i" },
              batch: { batchId: "b" },
            },
          ],
        },
      ],
    });
    mocks.baseRefOf.mockReturnValue("origin/main");
    mocks.textAtRef.mockReturnValue(
      `${JSON.stringify({ batchId: "b", signature: "s", entries: [] })}\n`,
    );

    await attributedOf(contextOf(), report(caseOf("a")), undefined);

    expect((mocks.attributeFailure.mock.calls[0]?.[0] as { expectation: string }).expectation).toBe(
      ExpectationChange.Unchanged,
    );
  });
});
