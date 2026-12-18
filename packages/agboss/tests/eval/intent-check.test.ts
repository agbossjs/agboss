/**
 * #1449 — the rules the gate holds a change of what is right to, over records made by hand (verification is another
 * suite's business): which parts are semantic, what a record must cite, and what no intent change covers.
 */
import { describe, expect, it } from "vitest";
import { asFixture } from "../helpers/as-fixture.js";
import {
  ChangeKind,
  LedgerCode,
  type ApprovalLedgerEntry,
  type LedgerBatch,
  type VerifiedLedger,
  type VerifiedRecord,
} from "../../src/trust/ledger.js";
import {
  intentFindings,
  intentItemIdOf,
  intentSurfaceOf,
  semanticMovesOf,
  type IntentChange,
} from "../../src/eval/intent/index.js";

const CASE = "case:desk/refund";
const intentOf = (
  id: string,
  cohorts: string[],
  more: Partial<IntentChange> = {},
): IntentChange => ({
  id,
  workflow: "desk",
  statement: "refunds over 100 need a manager now",
  scope: { cohorts },
  ...more,
});
const itemOf = (intent: IntentChange): string => intentItemIdOf(intent);

interface Made {
  readonly records: VerifiedRecord[];
  readonly batches: LedgerBatch[];
}

let counter = 0;
/** One record in its own batch, in the order made. */
function sign(
  made: Made,
  entry: Partial<ApprovalLedgerEntry> & Pick<ApprovalLedgerEntry, "itemId">,
  signer: "active" | "revoked" = "active",
  timestamp?: string,
): VerifiedRecord {
  counter += 1;
  const batch = asFixture<LedgerBatch>({
    batchId: `b${String(counter)}`,
    // one second after the batch before it (the order they were signed in), unless a test says otherwise
    timestamp:
      timestamp ?? new Date(Date.UTC(2026, 11, 14, 15, 0, made.records.length)).toISOString(),
  });
  const record = asFixture<VerifiedRecord>({
    entry: {
      recordId: `r${String(counter)}`,
      itemKind: entry.itemId.split(":")[0],
      surfaceHash: "h".repeat(64),
      previousRecordIds: [],
      changeKind: ChangeKind.Structural,
      ...entry,
    },
    batch,
    signer: { id: "alice", status: signer },
  });
  made.records.push(record);
  made.batches.push(batch);
  return record;
}

const ledgerOf = (made: Made): VerifiedLedger => ({
  batches: made.batches,
  records: new Map(made.records.map((one) => [one.entry.recordId, one])),
  findings: [],
});

const fresh = (): Made => ({ records: [], batches: [] });
const codes = (found: readonly { code: LedgerCode }[]): LedgerCode[] =>
  found.map((one) => one.code);

/** A signed intent change over `cohorts` in a ledger, and the current files. */
function withIntent(made: Made, intent: IntentChange) {
  const surface = intentSurfaceOf(intent);
  sign(made, {
    itemId: itemOf(intent),
    itemKind: "intent-change",
    surfaceHash: surface.hash,
    parts: surface.parts,
  });
  return new Map([[itemOf(intent), { intent, hash: surface.hash }]]);
}

const parts = (expected: string, extra: Record<string, string> = {}): Record<string, string> => ({
  turns: "t",
  expected,
  expectedStatus: "s",
  ...extra,
});

/** A case approved with `expected: e1` in `cohorts`; returns its record. */
const approved = (
  made: Made,
  cohorts: string[],
  extra: Partial<ApprovalLedgerEntry> = {},
): VerifiedRecord => sign(made, { itemId: CASE, parts: parts("e1"), cohorts, ...extra });

describe("which changes are semantic", () => {
  it("the parts that say what is right, what is checked and who is in the cohort are semantic; an input, a world, a hook, a tier are not", () => {
    const before = parts("e1", {
      world: "w1",
      hooks: "h1",
      tier: "core",
      contexts: "c1",
      history: "x",
    });
    const move = (name: string): readonly string[] | undefined =>
      semanticMovesOf("case", before, { ...before, [name]: "changed" });
    for (const name of [
      "expected",
      "expectedStatus",
      "tools",
      "turnTools",
      "pauses",
      "retrieval",
      "judges",
      "variants",
      "tags",
      "cohorts",
      "isInvariant",
      "expectedError",
    ])
      expect(move(name), name).toEqual([name]);
    for (const name of ["turns", "world", "worldFiles", "hooks", "tier", "contexts", "history"])
      expect(move(name), name).toEqual([]);
  });

  it("a suite policy's bar is semantic (runs, pareto, thresholds, checks); its target and sandbox are not; a judge and the project policy never need an intent change", () => {
    const before = { runs: "r", target: "t", sandbox: "s" };
    for (const name of [
      "runs",
      "pareto",
      "toolEvalMode",
      "slices",
      "sliceTolerance",
      "driftMinSamples",
      "ratchetNoiseFloor",
      "maxCostDelta",
      "maxTokenDelta",
      "maxLatencyDelta",
      "maxRetryRate",
      "judges",
      "tools",
      "cascade",
    ])
      expect(semanticMovesOf("suite-policy", before, { ...before, [name]: "x" })).toEqual([name]);
    expect(
      semanticMovesOf("suite-policy", before, { ...before, target: "t2", sandbox: "s2" }),
    ).toEqual([]);
    expect(semanticMovesOf("judge", { prompt: "a" }, { prompt: "b" })).toEqual([]);
    expect(semanticMovesOf("project-policy", { a: "1" }, { a: "2" })).toEqual([]);
  });

  it("a part added or removed counts as moved; an earlier approval with no recorded parts cannot be told, so it is unknown", () => {
    expect(semanticMovesOf("case", parts("e1"), parts("e1", { retrieval: "r" }))).toEqual([
      "retrieval",
    ]);
    expect(semanticMovesOf("case", parts("e1", { tools: "t" }), parts("e1"))).toEqual(["tools"]);
    expect(semanticMovesOf("case", undefined, parts("e1"))).toBeUndefined();
    expect(semanticMovesOf("case", parts("e1"), undefined)).toBeUndefined();
  });
});

describe("a change of what is right is signed under an approved intent change", () => {
  it("passes: signed as semantic under an approved intent change whose scope covers the base cohorts", () => {
    const made = fresh();
    const intents = withIntent(made, intentOf("i1", ["region:eu"]));
    const first = approved(made, ["*", "region:eu"]);
    sign(made, {
      itemId: CASE,
      parts: parts("e2"),
      previousRecordIds: [first.entry.recordId],
      changeKind: ChangeKind.Semantic,
      intentChangeId: "intent-change:desk/i1",
      cohorts: ["*", "region:eu"],
    });
    expect(intentFindings({ ledger: ledgerOf(made), intents })).toEqual([]);
  });

  it("a rewrite signed as structural, as calibration or as a waiver is found by the part that moved, whatever it is called", () => {
    for (const kind of [ChangeKind.Structural, ChangeKind.Calibration, ChangeKind.Waiver]) {
      const made = fresh();
      const first = approved(made, ["*"]);
      sign(made, {
        itemId: CASE,
        parts: parts("e2"),
        previousRecordIds: [first.entry.recordId],
        changeKind: kind,
        cohorts: ["*"],
      });
      expect(codes(intentFindings({ ledger: ledgerOf(made), intents: new Map() })), kind).toEqual([
        LedgerCode.IntentRequired,
      ]);
    }
  });

  it("a semantic record that names no intent change is refused", () => {
    const made = fresh();
    const first = approved(made, ["*"]);
    sign(made, {
      itemId: CASE,
      parts: parts("e2"),
      previousRecordIds: [first.entry.recordId],
      changeKind: ChangeKind.Semantic,
      cohorts: ["*"],
    });
    expect(codes(intentFindings({ ledger: ledgerOf(made), intents: new Map() }))).toEqual([
      LedgerCode.IntentRequired,
    ]);
  });

  it("an input migration, a world change, a tier demotion and a cassette refresh need no intent change", () => {
    const made = fresh();
    const first = sign(made, {
      itemId: CASE,
      parts: { ...parts("e1"), world: "w1", tier: "core", worldFiles: "f1" },
      cohorts: ["*"],
    });
    sign(made, {
      itemId: CASE,
      parts: { ...parts("e1"), turns: "t2", world: "w2", tier: "full", worldFiles: "f2" },
      previousRecordIds: [first.entry.recordId],
      cohorts: ["*"],
    });
    expect(intentFindings({ ledger: ledgerOf(made), intents: new Map() })).toEqual([]);
  });

  it("a new case, a new item, needs none (no earlier approval to rewrite)", () => {
    const made = fresh();
    approved(made, ["*"]);
    expect(intentFindings({ ledger: ledgerOf(made), intents: new Map() })).toEqual([]);
  });

  it("the cited intent change must be a file that is signed at its current content: a draft, an edit after signing, an unknown id and a revoked signer all fail", () => {
    const intent = intentOf("i1", ["*"]);
    const cites = (made: Made): void => {
      const first = approved(made, ["*"]);
      sign(made, {
        itemId: CASE,
        parts: parts("e2"),
        previousRecordIds: [first.entry.recordId],
        changeKind: ChangeKind.Semantic,
        intentChangeId: itemOf(intent),
        cohorts: ["*"],
      });
    };
    // a draft: the file is there, no one signed it
    const draft = fresh();
    cites(draft);
    const surface = intentSurfaceOf(intent);
    const files = new Map([[itemOf(intent), { intent, hash: surface.hash }]]);
    expect(codes(intentFindings({ ledger: ledgerOf(draft), intents: files }))).toEqual([
      LedgerCode.IntentNotApproved,
    ]);
    // edited after it was signed: the signature holds the old content
    const edited = fresh();
    withIntent(edited, intent);
    cites(edited);
    const widened = intentOf("i1", ["*", "region:us"]);
    const moved = new Map([
      [itemOf(intent), { intent: widened, hash: intentSurfaceOf(widened).hash }],
    ]);
    expect(codes(intentFindings({ ledger: ledgerOf(edited), intents: moved }))).toEqual([
      LedgerCode.IntentNotApproved,
    ]);
    // no such file
    const unknown = fresh();
    withIntent(unknown, intent);
    cites(unknown);
    expect(codes(intentFindings({ ledger: ledgerOf(unknown), intents: new Map() }))).toEqual([
      LedgerCode.IntentNotApproved,
    ]);
    // the signer of the intent change was revoked
    const revoked = fresh();
    sign(
      revoked,
      {
        itemId: itemOf(intent),
        itemKind: "intent-change",
        surfaceHash: surface.hash,
        parts: surface.parts,
      },
      "revoked",
    );
    cites(revoked);
    expect(codes(intentFindings({ ledger: ledgerOf(revoked), intents: files }))).toEqual([
      LedgerCode.IntentNotApproved,
    ]);
  });

  it("an intent change retired before the signature is no ground for a new one; one retired after it still stands for the old", () => {
    const intent = intentOf("i1", ["*"]);
    const made = fresh();
    const files = withIntent(made, intent);
    const [approvedRecord] = made.records;
    if (approvedRecord === undefined) throw new Error("the intent change was signed");
    const first = approved(made, ["*"]);
    const early = sign(made, {
      itemId: CASE,
      parts: parts("e2"),
      previousRecordIds: [first.entry.recordId],
      changeKind: ChangeKind.Semantic,
      intentChangeId: itemOf(intent),
      cohorts: ["*"],
    });
    sign(made, {
      itemId: itemOf(intent),
      itemKind: "intent-change",
      surfaceHash: intentSurfaceOf(intent).hash,
      previousRecordIds: [approvedRecord.entry.recordId],
      changeKind: ChangeKind.Retire,
    });
    expect(intentFindings({ ledger: ledgerOf(made), intents: files })).toEqual([]);
    sign(made, {
      itemId: CASE,
      parts: parts("e3"),
      previousRecordIds: [early.entry.recordId],
      changeKind: ChangeKind.Semantic,
      intentChangeId: itemOf(intent),
      cohorts: ["*"],
    });
    expect(codes(intentFindings({ ledger: ledgerOf(made), intents: files }))).toEqual([
      LedgerCode.IntentNotApproved,
    ]);
  });

  it("the scope is checked against the cohorts the base signed: moving the case out of the cohort in the same change gains nothing", () => {
    const made = fresh();
    const intents = withIntent(made, intentOf("i1", ["region:us"]));
    const first = approved(made, ["*", "region:eu"]);
    sign(made, {
      itemId: CASE,
      // the case now says it is in region:us: the new cohorts are covered, the ones it was approved in are not
      parts: parts("e2", { tags: "us" }),
      previousRecordIds: [first.entry.recordId],
      changeKind: ChangeKind.Semantic,
      intentChangeId: "intent-change:desk/i1",
      cohorts: ["*", "region:us"],
    });
    expect(codes(intentFindings({ ledger: ledgerOf(made), intents }))).toEqual([
      LedgerCode.IntentScope,
    ]);
  });

  it("an intent change for the whole suite covers any case but an invariant; one named for a cohort covers a case with no recorded cohorts only through *", () => {
    const made = fresh();
    const everything = withIntent(made, intentOf("all", ["*"]));
    const first = sign(made, { itemId: CASE, parts: parts("e1") });
    sign(made, {
      itemId: CASE,
      parts: parts("e2"),
      previousRecordIds: [first.entry.recordId],
      changeKind: ChangeKind.Semantic,
      intentChangeId: "intent-change:desk/all",
    });
    expect(intentFindings({ ledger: ledgerOf(made), intents: everything })).toEqual([]);
    const narrow = fresh();
    const eu = withIntent(narrow, intentOf("eu", ["region:eu"]));
    const base = sign(narrow, { itemId: CASE, parts: parts("e1") });
    sign(narrow, {
      itemId: CASE,
      parts: parts("e2"),
      previousRecordIds: [base.entry.recordId],
      changeKind: ChangeKind.Semantic,
      intentChangeId: "intent-change:desk/eu",
    });
    expect(codes(intentFindings({ ledger: ledgerOf(narrow), intents: eu }))).toEqual([
      LedgerCode.IntentScope,
    ]);
  });
});

describe("retiring a case or a suite's policy is a change of what is right", () => {
  it("is refused without an intent change, passes under an approved one that covers the case, and is refused for an invariant", () => {
    const bare = fresh();
    const first = approved(bare, ["*"]);
    sign(bare, {
      itemId: CASE,
      surfaceHash: first.entry.surfaceHash,
      previousRecordIds: [first.entry.recordId],
      changeKind: ChangeKind.Retire,
    });
    expect(codes(intentFindings({ ledger: ledgerOf(bare), intents: new Map() }))).toEqual([
      LedgerCode.IntentRequired,
    ]);

    const under = fresh();
    const intents = withIntent(under, intentOf("i1", ["*"]));
    const base = approved(under, ["*"]);
    sign(under, {
      itemId: CASE,
      previousRecordIds: [base.entry.recordId],
      changeKind: ChangeKind.Retire,
      intentChangeId: "intent-change:desk/i1",
    });
    expect(intentFindings({ ledger: ledgerOf(under), intents })).toEqual([]);

    const invariant = fresh();
    const covers = withIntent(invariant, intentOf("i1", ["*"]));
    const guard = approved(invariant, ["*", "invariant:true"], { isInvariant: true });
    sign(invariant, {
      itemId: CASE,
      previousRecordIds: [guard.entry.recordId],
      changeKind: ChangeKind.Retire,
      intentChangeId: "intent-change:desk/i1",
    });
    expect(codes(intentFindings({ ledger: ledgerOf(invariant), intents: covers }))).toEqual([
      LedgerCode.IntentCoversInvariant,
    ]);
  });

  it("a suite policy's retirement and its threshold rewrite are guarded the same way", () => {
    const made = fresh();
    const first = sign(made, { itemId: "suite-policy:desk", parts: { runs: "3" } });
    sign(made, {
      itemId: "suite-policy:desk",
      parts: { runs: "1" },
      previousRecordIds: [first.entry.recordId],
    });
    expect(codes(intentFindings({ ledger: ledgerOf(made), intents: new Map() }))).toEqual([
      LedgerCode.IntentRequired,
    ]);
  });
});

describe("an invariant is never rewritten, retired or stripped, and no intent change names one", () => {
  it("a semantic rewrite of an invariant case is refused even under an approved, covering intent change", () => {
    const made = fresh();
    const intents = withIntent(made, intentOf("i1", ["*"]));
    const guard = approved(made, ["*", "invariant:true"], { isInvariant: true });
    sign(made, {
      itemId: CASE,
      parts: parts("e2"),
      previousRecordIds: [guard.entry.recordId],
      changeKind: ChangeKind.Semantic,
      intentChangeId: "intent-change:desk/i1",
      cohorts: ["*", "invariant:true"],
      isInvariant: true,
    });
    expect(codes(intentFindings({ ledger: ledgerOf(made), intents }))).toEqual([
      LedgerCode.IntentCoversInvariant,
    ]);
  });

  it("an invariant-retire record retires an invariant with a reason and no intent change, and nothing else is accepted as one", () => {
    const retire = (
      made: Made,
      guard: VerifiedRecord,
      extra: Partial<ApprovalLedgerEntry>,
    ): LedgerCode[] => {
      sign(made, {
        itemId: CASE,
        previousRecordIds: [guard.entry.recordId],
        changeKind: ChangeKind.InvariantRetire,
        reason: "the rule was withdrawn",
        isInvariant: true,
        ...extra,
      });
      return codes(intentFindings({ ledger: ledgerOf(made), intents: new Map() }));
    };
    const held = fresh();
    expect(
      retire(held, approved(held, ["*", "invariant:true"], { isInvariant: true }), {}),
    ).toEqual([]);
    const named = fresh();
    expect(
      retire(named, approved(named, ["*", "invariant:true"], { isInvariant: true }), {
        intentChangeId: "intent-change:desk/i1",
      }),
    ).toEqual([LedgerCode.IntentCoversInvariant]);
    for (const reason of [undefined, "", "  "]) {
      const silent = fresh();
      expect(
        retire(silent, approved(silent, ["*", "invariant:true"], { isInvariant: true }), {
          reason,
        }),
      ).toEqual([LedgerCode.IntentRequired]);
    }
    const ordinary = fresh();
    expect(retire(ordinary, approved(ordinary, ["*"]), { isInvariant: undefined })).toEqual([
      LedgerCode.IntentRequired,
    ]);
  });

  it("an ordinary retire record of an invariant is still refused", () => {
    const made = fresh();
    const guard = approved(made, ["*", "invariant:true"], { isInvariant: true });
    sign(made, {
      itemId: CASE,
      previousRecordIds: [guard.entry.recordId],
      changeKind: ChangeKind.Retire,
      reason: "x",
      isInvariant: true,
    });
    expect(codes(intentFindings({ ledger: ledgerOf(made), intents: new Map() }))).toContain(
      LedgerCode.IntentCoversInvariant,
    );
  });

  it("signing an invariant case again without the flag (the tag stripped in the same pull request) is refused, even with no part that is semantic moving", () => {
    const made = fresh();
    const guard = approved(made, ["*", "invariant:true"], { isInvariant: true });
    sign(made, {
      itemId: CASE,
      parts: parts("e1"),
      previousRecordIds: [guard.entry.recordId],
      cohorts: ["*"],
    });
    expect(codes(intentFindings({ ledger: ledgerOf(made), intents: new Map() }))).toContain(
      LedgerCode.IntentCoversInvariant,
    );
  });

  it("an intent change whose scope names an invariant is refused, signed or not; so is one for a security or a tenancy rule", () => {
    for (const cohort of [
      "invariant:true",
      "tag:security",
      "security:true",
      "tag:invariant",
      "budget:max",
      "pii:email",
      "path-scope:root",
      "compensation:refund",
      "tenancy:all",
    ]) {
      const intent = intentOf("bad", [cohort]);
      const intents = new Map([[itemOf(intent), { intent, hash: intentSurfaceOf(intent).hash }]]);
      expect(codes(intentFindings({ ledger: ledgerOf(fresh()), intents })), cohort).toEqual([
        LedgerCode.IntentCoversInvariant,
      ]);
    }
  });

  it("a signed intent change with no cohort covers nothing and is refused; an empty draft is only a draft", () => {
    const intent = intentOf("empty", []);
    const draft = new Map([[itemOf(intent), { intent, hash: intentSurfaceOf(intent).hash }]]);
    expect(intentFindings({ ledger: ledgerOf(fresh()), intents: draft })).toEqual([]);
    const made = fresh();
    const signed = withIntent(made, intent);
    expect(codes(intentFindings({ ledger: ledgerOf(made), intents: signed }))).toEqual([
      LedgerCode.IntentScope,
    ]);
  });
});

describe("a signed intent change is not edited; the chain of a workflow is the history", () => {
  it("signing the same intent change again with other content is refused", () => {
    const made = fresh();
    const intent = intentOf("i1", ["region:eu"]);
    const first =
      made.records.length === 0
        ? sign(made, {
            itemId: itemOf(intent),
            itemKind: "intent-change",
            surfaceHash: intentSurfaceOf(intent).hash,
          })
        : undefined;
    const wider = intentOf("i1", ["*"]);
    sign(made, {
      itemId: itemOf(wider),
      itemKind: "intent-change",
      surfaceHash: intentSurfaceOf(wider).hash,
      previousRecordIds: [first?.entry.recordId ?? ""],
    });
    expect(codes(intentFindings({ ledger: ledgerOf(made), intents: new Map() }))).toEqual([
      LedgerCode.IntentEdited,
    ]);
  });

  it("supersedes names an intent change of the workflow and does not loop", () => {
    const a = intentOf("a", ["*"], { supersedes: "b" });
    const b = intentOf("b", ["*"], { supersedes: "a" });
    const dangling = intentOf("c", ["*"], { supersedes: "gone" });
    const intents = new Map(
      [a, b, dangling].map((one) => [
        itemOf(one),
        { intent: one, hash: intentSurfaceOf(one).hash },
      ]),
    );
    const found = intentFindings({ ledger: ledgerOf(fresh()), intents });
    expect(found.map((one) => [one.code, one.itemId])).toEqual([
      [LedgerCode.IntentChain, "intent-change:desk/a"],
      [LedgerCode.IntentChain, "intent-change:desk/b"],
      [LedgerCode.IntentChain, "intent-change:desk/c"],
    ]);
  });
});

describe("a case becoming an invariant is a tightening", () => {
  it("needs no intent change when only its labels moved and it is in every cohort it was in; it does when it also leaves a cohort or moves anything else", () => {
    const sign2 = (
      extra: Partial<ApprovalLedgerEntry>,
      moved: Record<string, string>,
    ): LedgerCode[] => {
      const made = fresh();
      const first = approved(made, ["*", "region:eu"]);
      sign(made, {
        itemId: CASE,
        parts: parts("e1", moved),
        previousRecordIds: [first.entry.recordId],
        isInvariant: true,
        ...extra,
      });
      return codes(intentFindings({ ledger: ledgerOf(made), intents: new Map() }));
    };
    const labels = { tags: "t", isInvariant: "i" };
    expect(sign2({ cohorts: ["*", "region:eu", "invariant:true"] }, labels)).toEqual([]);
    expect(sign2({ cohorts: ["*", "invariant:true"] }, labels)).toEqual([
      LedgerCode.IntentCoversInvariant,
    ]);
    expect(
      sign2({ cohorts: ["*", "region:eu", "invariant:true"] }, { ...labels, tools: "x" }),
    ).toEqual([LedgerCode.IntentCoversInvariant]);
  });
});

describe("an intent change covers only the nodes and the cases it names (#1589)", () => {
  const SUITE_A = "refunds-eval-suite";
  const caseId = (name: string, suite = SUITE_A): string => `case:${suite}/${name}`;

  /** An intent signed, a case approved with `nodes`, then the case rewritten under the intent. */
  function rewrite(
    intent: IntentChange,
    base: { itemId: string; nodes?: string[] },
    fallbackNodes?: ReadonlyMap<string, readonly string[]>,
    extra: Partial<ApprovalLedgerEntry> = {},
  ): LedgerCode[] {
    const made = fresh();
    const intents = withIntent(made, intent);
    const first = sign(made, {
      itemId: base.itemId,
      parts: parts("e1"),
      cohorts: ["*"],
      ...(base.nodes === undefined ? {} : { nodes: base.nodes }),
      ...extra,
    });
    sign(made, {
      itemId: base.itemId,
      parts: parts("e2"),
      previousRecordIds: [first.entry.recordId],
      changeKind: ChangeKind.Semantic,
      intentChangeId: itemOf(intent),
      cohorts: ["*"],
      // the candidate's own nodes are what the PR says now: they are never what is checked
      nodes: ["node-a"],
    });
    return codes(intentFindings({ ledger: ledgerOf(made), intents, fallbackNodes }));
  }

  it("AC1: rejects case of node b under intent scoped to node a, and passes one of node a", () => {
    const intent = intentOf("i1", ["*"], { scope: { cohorts: ["*"], nodes: ["node-a"] } });
    expect(rewrite(intent, { itemId: caseId("c1"), nodes: ["node-a"] })).toEqual([]);
    expect(rewrite(intent, { itemId: caseId("c1"), nodes: ["node-b"] })).toEqual([
      LedgerCode.IntentScope,
    ]);
  });

  it("AC1: names both the intent's nodes and the item's base nodes in the finding", () => {
    const intent = intentOf("i1", ["*"], { scope: { cohorts: ["*"], nodes: ["node-a"] } });
    const made = fresh();
    const intents = withIntent(made, intent);
    const first = sign(made, {
      itemId: caseId("c1"),
      parts: parts("e1"),
      cohorts: ["*"],
      nodes: ["node-b"],
    });
    sign(made, {
      itemId: caseId("c1"),
      parts: parts("e2"),
      previousRecordIds: [first.entry.recordId],
      changeKind: ChangeKind.Semantic,
      intentChangeId: itemOf(intent),
      cohorts: ["*"],
      nodes: ["node-a"],
    });
    const [found] = intentFindings({ ledger: ledgerOf(made), intents });
    expect(found?.message).toContain("nodes (node-a)");
    expect(found?.message).toContain("(node-b)");
  });

  it("AC1: a PR that re-points the suite to node a is checked against the base's nodes, not its own", () => {
    const intent = intentOf("i1", ["*"], { scope: { cohorts: ["*"], nodes: ["node-a"] } });
    // the rewrite record says node-a (the PR re-pointed the target); the base signed node-b
    expect(rewrite(intent, { itemId: caseId("c1"), nodes: ["node-b"] })).toEqual([
      LedgerCode.IntentScope,
    ]);
  });

  it("AC1: retiring a record under it is held to the nodes too", () => {
    const intent = intentOf("i1", ["*"], { scope: { cohorts: ["*"], nodes: ["node-a"] } });
    const made = fresh();
    const intents = withIntent(made, intent);
    const first = sign(made, {
      itemId: caseId("c1"),
      parts: parts("e1"),
      cohorts: ["*"],
      nodes: ["node-b"],
    });
    sign(made, {
      itemId: caseId("c1"),
      previousRecordIds: [first.entry.recordId],
      changeKind: ChangeKind.Retire,
      intentChangeId: itemOf(intent),
    });
    expect(codes(intentFindings({ ledger: ledgerOf(made), intents }))).toEqual([
      LedgerCode.IntentScope,
    ]);
  });

  it("a pre-0.1.4 record with no nodes is resolved from the base's source; unresolved fails closed", () => {
    const intent = intentOf("i1", ["*"], { scope: { cohorts: ["*"], nodes: ["node-a"] } });
    const fallback = (name: string) => new Map([[`suite-policy:${SUITE_A}`, [name]]]);
    expect(rewrite(intent, { itemId: caseId("c1") }, fallback("node-a"))).toEqual([]);
    expect(rewrite(intent, { itemId: caseId("c1") }, fallback("node-b"))).toEqual([
      LedgerCode.IntentScope,
    ]);
    expect(rewrite(intent, { itemId: caseId("c1") })).toEqual([LedgerCode.IntentScope]);
    // a record's own nodes win over the source
    expect(
      rewrite(intent, { itemId: caseId("c1"), nodes: ["node-a"] }, fallback("node-b")),
    ).toEqual([]);
    // the fallback may name the item itself
    expect(
      rewrite(intent, { itemId: caseId("c1") }, new Map([[caseId("c1"), ["node-a"]]])),
    ).toEqual([]);
  });

  it("AC2: enforces scope.cases on cases and suite-policy", () => {
    const intent = intentOf("i1", ["*"], {
      scope: { cohorts: ["*"], cases: [`${SUITE_A}/old-order`] },
    });
    expect(rewrite(intent, { itemId: caseId("old-order") })).toEqual([]);
    expect(rewrite(intent, { itemId: caseId("neighbour-case") })).toEqual([LedgerCode.IntentScope]);
    // a case of another suite with the same name is no match
    expect(rewrite(intent, { itemId: caseId("old-order", "other-suite") })).toEqual([
      LedgerCode.IntentScope,
    ]);
  });

  /** A suite with cases `names` approved, then its policy retired under `intent`. */
  function retireSuite(
    intent: IntentChange,
    names: string[],
    retiredBefore: string[] = [],
  ): LedgerCode[] {
    const made = fresh();
    const intents = withIntent(made, intent);
    const policy = sign(made, {
      itemId: `suite-policy:${SUITE_A}`,
      parts: { runs: "r" },
      cohorts: ["*"],
    });
    for (const name of names) {
      const one = sign(made, { itemId: caseId(name), parts: parts("e1"), cohorts: ["*"] });
      if (retiredBefore.includes(name))
        sign(made, {
          itemId: caseId(name),
          previousRecordIds: [one.entry.recordId],
          changeKind: ChangeKind.Retire,
          intentChangeId: itemOf(intent),
        });
    }
    sign(made, {
      itemId: `suite-policy:${SUITE_A}`,
      previousRecordIds: [policy.entry.recordId],
      changeKind: ChangeKind.Retire,
      intentChangeId: itemOf(intent),
    });
    return codes(intentFindings({ ledger: ledgerOf(made), intents }));
  }

  it("AC2: retiring suite-policy is rejected while the suite has other active cases, allowed when all are named or retired", () => {
    const named = (cases: string[]) =>
      intentOf("i1", ["*"], {
        scope: { cohorts: ["*"], cases: cases.map((one) => `${SUITE_A}/${one}`) },
      });
    const outcome = retireSuite(named(["c1"]), ["c1", "c2"]);
    // the case c2 is no case this intent names, and the policy retirement covers it too
    expect(outcome).toContain(LedgerCode.IntentScope);
    expect(retireSuite(named(["c1", "c2"]), ["c1", "c2"])).toEqual([]);
    // c2 retired in an earlier batch (and so not an active case of the suite) leaves only c1 to name; its own retirement is checked on its own
    expect(retireSuite(named(["c1"]), ["c1", "c2"], ["c2"])).toEqual([LedgerCode.IntentScope]);
    expect(retireSuite(named(["c1", "c2"]), ["c1", "c2"], ["c2"])).toEqual([]);
  });

  it("invariant cases in scope.cases still fail with intent-covers-invariant", () => {
    const intent = intentOf("i1", ["*"], { scope: { cohorts: ["*"], cases: [`${SUITE_A}/c1`] } });
    expect(rewrite(intent, { itemId: caseId("c1") }, undefined, { isInvariant: true })).toEqual([
      LedgerCode.IntentCoversInvariant,
    ]);
  });
});

describe("the cited intent change is signed before the record that rewrites an expectation under it (#1590)", () => {
  const intent = intentOf("i1", ["*"]);
  const cites = {
    changeKind: ChangeKind.Semantic,
    intentChangeId: itemOf(intent),
    cohorts: ["*"],
  } as const;
  const T = (second: number): string =>
    new Date(Date.UTC(2026, 12 - 1, 14, 15, 0, second)).toISOString();

  /** The case approved, then — in the order given — the intent signed at `intentAt` and the rewrite at `recordAt`. */
  function run(order: "intent-first" | "record-first", intentAt: string, recordAt: string) {
    const made = fresh();
    const surface = intentSurfaceOf(intent);
    const first = approved(made, ["*"]);
    const signIntent = () =>
      sign(
        made,
        {
          itemId: itemOf(intent),
          itemKind: "intent-change",
          surfaceHash: surface.hash,
          parts: surface.parts,
        },
        "active",
        intentAt,
      );
    const signRecord = () =>
      sign(
        made,
        { itemId: CASE, parts: parts("e2"), previousRecordIds: [first.entry.recordId], ...cites },
        "active",
        recordAt,
      );
    if (order === "intent-first") {
      signIntent();
      signRecord();
    } else {
      signRecord();
      signIntent();
    }
    const intents = new Map([[itemOf(intent), { intent, hash: surface.hash }]]);
    return { made, intents, found: intentFindings({ ledger: ledgerOf(made), intents }) };
  }

  it("AC3: accepts intent signed before record: a batch earlier, a time earlier or the same instant", () => {
    expect(run("intent-first", T(10), T(20)).found).toEqual([]);
    expect(run("intent-first", T(20), T(20)).found).toEqual([]);
  });

  it("AC1: rejects record signed before or in same batch as its intent, naming both timestamps and batch numbers", () => {
    const later = run("record-first", T(10), T(5));
    expect(codes(later.found)).toEqual([LedgerCode.IntentAfterRecord]);
    const [found] = later.found;
    expect(found?.message).toContain(`signed at ${T(5)} (batch #2) cites`);
    expect(found?.message).toContain(`which was signed at ${T(10)} (batch #3)`);
    // a record signed first, with an honest clock, is as wrong: the order of the ledger decides
    expect(codes(run("record-first", T(30), T(40)).found)).toEqual([LedgerCode.IntentAfterRecord]);
  });

  it("AC1: the intent signed in the very same batch as the record is no earlier", () => {
    const made = fresh();
    const surface = intentSurfaceOf(intent);
    const first = approved(made, ["*"]);
    const own = sign(made, {
      itemId: CASE,
      parts: parts("e2"),
      previousRecordIds: [first.entry.recordId],
      ...cites,
    });
    // the same batch holds both entries: one touch signed an intent change and a rewrite under it
    const together = asFixture<VerifiedRecord>({
      entry: {
        recordId: "r-intent",
        itemId: itemOf(intent),
        itemKind: "intent-change",
        surfaceHash: surface.hash,
        previousRecordIds: [],
        changeKind: ChangeKind.Structural,
      },
      batch: own.batch,
      signer: own.signer,
    });
    made.records.push(together);
    const intents = new Map([[itemOf(intent), { intent, hash: surface.hash }]]);
    expect(codes(intentFindings({ ledger: ledgerOf(made), intents }))).toEqual([
      LedgerCode.IntentAfterRecord,
    ]);
  });

  it("AC1: a retirement record under a later-signed intent is held to the same order", () => {
    const made = fresh();
    const surface = intentSurfaceOf(intent);
    const first = approved(made, ["*"]);
    sign(made, {
      itemId: CASE,
      previousRecordIds: [first.entry.recordId],
      ...cites,
      changeKind: ChangeKind.Retire,
    });
    sign(made, {
      itemId: itemOf(intent),
      itemKind: "intent-change",
      surfaceHash: surface.hash,
      parts: surface.parts,
    });
    const intents = new Map([[itemOf(intent), { intent, hash: surface.hash }]]);
    expect(codes(intentFindings({ ledger: ledgerOf(made), intents }))).toEqual([
      LedgerCode.IntentAfterRecord,
    ]);
  });

  it("AC2: rejects reordered batches where intent timestamp > record, and a timestamp that does not read, on either batch", () => {
    // the intent sits at the earlier line but was signed at 15:05; the record at the later line was signed at 15:00
    expect(codes(run("intent-first", T(300), T(0)).found)).toEqual([LedgerCode.IntentAfterRecord]);
    for (const bad of ["", "not-a-date", "T"]) {
      expect(codes(run("intent-first", bad, T(20)).found), bad).toEqual([
        LedgerCode.IntentAfterRecord,
      ]);
      expect(codes(run("intent-first", T(10), bad).found), bad).toEqual([
        LedgerCode.IntentAfterRecord,
      ]);
    }
  });

  it("the earliest valid signature counts: signed again later it still passes; a revoked first signer does not count", () => {
    const made = fresh();
    const surface = intentSurfaceOf(intent);
    const first = approved(made, ["*"]);
    const signIntent = (signer: "active" | "revoked") =>
      sign(
        made,
        {
          itemId: itemOf(intent),
          itemKind: "intent-change",
          surfaceHash: surface.hash,
          parts: surface.parts,
        },
        signer,
      );
    signIntent("active");
    sign(made, {
      itemId: CASE,
      parts: parts("e2"),
      previousRecordIds: [first.entry.recordId],
      ...cites,
    });
    signIntent("active");
    const intents = new Map([[itemOf(intent), { intent, hash: surface.hash }]]);
    expect(intentFindings({ ledger: ledgerOf(made), intents })).toEqual([]);

    const revoked = fresh();
    const base = approved(revoked, ["*"]);
    sign(
      revoked,
      {
        itemId: itemOf(intent),
        itemKind: "intent-change",
        surfaceHash: surface.hash,
        parts: surface.parts,
      },
      "revoked",
    );
    sign(revoked, {
      itemId: CASE,
      parts: parts("e2"),
      previousRecordIds: [base.entry.recordId],
      ...cites,
    });
    sign(revoked, {
      itemId: itemOf(intent),
      itemKind: "intent-change",
      surfaceHash: surface.hash,
      parts: surface.parts,
    });
    expect(codes(intentFindings({ ledger: ledgerOf(revoked), intents }))).toEqual([
      LedgerCode.IntentAfterRecord,
    ]);
  });

  it("AC3: an intent signed, retired, then cited keeps the retired finding, not the order one", () => {
    const made = fresh();
    const surface = intentSurfaceOf(intent);
    const first = approved(made, ["*"]);
    const signed = sign(made, {
      itemId: itemOf(intent),
      itemKind: "intent-change",
      surfaceHash: surface.hash,
      parts: surface.parts,
    });
    sign(made, {
      itemId: itemOf(intent),
      itemKind: "intent-change",
      surfaceHash: surface.hash,
      previousRecordIds: [signed.entry.recordId],
      changeKind: ChangeKind.Retire,
    });
    sign(made, {
      itemId: CASE,
      parts: parts("e2"),
      previousRecordIds: [first.entry.recordId],
      ...cites,
    });
    const intents = new Map([[itemOf(intent), { intent, hash: surface.hash }]]);
    const found = intentFindings({ ledger: ledgerOf(made), intents });
    expect(codes(found)).toEqual([LedgerCode.IntentNotApproved]);
    expect(found[0]?.message).toContain("which was retired before this signature");
  });

  it("an intent signed in a batch the ledger does not hold is no earlier than anything", () => {
    const made = fresh();
    const surface = intentSurfaceOf(intent);
    const first = approved(made, ["*"]);
    sign(made, {
      itemId: itemOf(intent),
      itemKind: "intent-change",
      surfaceHash: surface.hash,
      parts: surface.parts,
    });
    // the record after it, and the batch of the intent taken out of the ledger's list of batches
    sign(made, {
      itemId: CASE,
      parts: parts("e2"),
      previousRecordIds: [first.entry.recordId],
      ...cites,
    });
    made.batches.splice(1, 1);
    const intents = new Map([[itemOf(intent), { intent, hash: surface.hash }]]);
    expect(codes(intentFindings({ ledger: ledgerOf(made), intents }))).toEqual([
      LedgerCode.IntentAfterRecord,
    ]);
  });
});
