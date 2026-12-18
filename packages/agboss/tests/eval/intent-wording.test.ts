/**
 * #1449, the trust shard: what the intent rules say, word for word and in the exact conditions (the findings are what
 * a reviewer reads in a pull request), over records made by hand.
 */
import { describe, expect, it } from "vitest";
import { asFixture } from "../helpers/as-fixture.js";
import {
  ChangeKind,
  ledgerFinding,
  LedgerCode,
  type ApprovalLedgerEntry,
  type LedgerBatch,
  type LedgerFinding,
  type VerifiedLedger,
  type VerifiedRecord,
} from "../../src/trust/ledger.js";
import {
  attributeFailure,
  ExpectationChange,
  FailureAttribution,
  intentCovers,
  intentDraftOf,
  intentFindings,
  intentItemIdOf,
  intentPathOf,
  intentSurfaceOf,
  intentTextOf,
  isInvariantCohort,
  parseIntentChange,
  semanticMovesOf,
  type CurrentIntent,
  type IntentChange,
} from "../../src/eval/intent/index.js";

const CASE = "case:desk/refund";
const HASH = "h".repeat(64);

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

interface Made {
  readonly records: VerifiedRecord[];
  readonly batches: (LedgerBatch | undefined)[];
}
const fresh = (): Made => ({ records: [], batches: [] });

/** One record in its own batch `b<recordId>`; `batch: false` leaves its batch out of the ledger. */
function sign(
  made: Made,
  recordId: string,
  entry: Partial<ApprovalLedgerEntry> & { readonly itemId: string },
  more: { signer?: "active" | "revoked"; batch?: boolean } = {},
): VerifiedRecord {
  const batch = asFixture<LedgerBatch>({
    batchId: `b-${recordId}`,
    timestamp: new Date(Date.UTC(2026, 11, 14, 15, 0, made.records.length)).toISOString(),
  });
  const record = asFixture<VerifiedRecord>({
    entry: {
      recordId,
      itemKind: entry.itemId.split(":")[0],
      surfaceHash: HASH,
      previousRecordIds: [],
      changeKind: ChangeKind.Structural,
      ...entry,
    },
    batch,
    signer: { id: "alice", status: more.signer ?? "active" },
  });
  made.records.push(record);
  if (more.batch !== false) made.batches.push(batch);
  return record;
}

const ledgerOf = (made: Made, reversed = false): VerifiedLedger =>
  asFixture<VerifiedLedger>({
    batches: made.batches.filter((one) => one !== undefined),
    records: new Map(
      (reversed ? [...made.records].reverse() : made.records).map((one) => [
        one.entry.recordId,
        one,
      ]),
    ),
    findings: [],
  });

const intentsOf = (...all: [IntentChange, string?][]): Map<string, CurrentIntent> =>
  new Map(
    all.map(([intent, hash]) => [
      intentItemIdOf(intent),
      { intent, hash: hash ?? intentSurfaceOf(intent).hash },
    ]),
  );

/** The intent change signed in a ledger as an item, at its current content. */
function signIntent(made: Made, recordId: string, intent: IntentChange): void {
  const surface = intentSurfaceOf(intent);
  sign(made, recordId, {
    itemId: intentItemIdOf(intent),
    itemKind: "intent-change",
    surfaceHash: surface.hash,
    parts: surface.parts,
  });
}

const run = (
  made: Made,
  intents: Map<string, CurrentIntent> = new Map(),
  reversed = false,
): readonly LedgerFinding[] => intentFindings({ ledger: ledgerOf(made, reversed), intents });

const at = (recordId: string, batchId: string, itemId = CASE) => ({ itemId, recordId, batchId });
const parts = (expected: string, more: Record<string, string> = {}): Record<string, string> => ({
  turns: "t",
  expected,
  ...more,
});
const I1 = "intent-change:desk/i1";

describe("the words of a finding against a record that rewrites or retires a guarded item", () => {
  it("a semantic change with no intent change says so, in the words of what it does", () => {
    const made = fresh();
    sign(made, "r1", { itemId: CASE, parts: parts("e1"), cohorts: ["*"] });
    sign(made, "r2", {
      itemId: CASE,
      parts: parts("e2", { tools: "x" }),
      previousRecordIds: ["r1"],
      changeKind: ChangeKind.Structural,
    });
    expect(run(made)).toEqual([
      ledgerFinding(
        LedgerCode.IntentRequired,
        `record r2 changes expected, tools of ${CASE} and is signed as structural with no intent change: a change of what is right is signed under an approved intent change, whatever it is called`,
        at("r2", "b-r2"),
      ),
    ]);
  });

  it("a record that names no parts of the earlier approval counts as semantic, and says why", () => {
    const made = fresh();
    sign(made, "r1", { itemId: CASE, cohorts: ["*"] });
    sign(made, "r2", { itemId: CASE, parts: parts("e1"), previousRecordIds: ["r1"] });
    expect(run(made).map((one) => one.message)).toEqual([
      `[eval.intent-required] record r2 changes it (the parts of the earlier approval are not recorded, so it counts as semantic) of ${CASE} and is signed as structural with no intent change: a change of what is right is signed under an approved intent change, whatever it is called`,
    ]);
  });

  it("a retirement with no intent change says it retires, whatever it is called", () => {
    const made = fresh();
    sign(made, "r1", { itemId: CASE, parts: parts("e1"), cohorts: ["*"] });
    sign(made, "r2", {
      itemId: CASE,
      parts: parts("e1"),
      previousRecordIds: ["r1"],
      changeKind: ChangeKind.Retire,
      reason: "gone",
    });
    expect(run(made).map((one) => one.message)).toEqual([
      `[eval.intent-required] record r2 retires it of ${CASE} and is signed as retire with no intent change: a change of what is right is signed under an approved intent change, whatever it is called`,
    ]);
  });

  it("an intent change named by a record that is neither semantic nor a retirement does not count", () => {
    const made = fresh();
    const intent = intentOf("i1", ["*"]);
    signIntent(made, "ri", intent);
    sign(made, "r1", { itemId: CASE, parts: parts("e1"), cohorts: ["*"] });
    sign(made, "r2", {
      itemId: CASE,
      parts: parts("e2"),
      previousRecordIds: ["r1"],
      changeKind: ChangeKind.Structural,
      intentChangeId: I1,
    });
    expect(run(made, intentsOf([intent])).map((one) => one.code)).toEqual([
      LedgerCode.IntentRequired,
    ]);
  });

  it("an intent change no file holds is not approved, and the finding names it", () => {
    const made = fresh();
    sign(made, "r1", { itemId: CASE, parts: parts("e1"), cohorts: ["*"] });
    sign(made, "r2", {
      itemId: CASE,
      parts: parts("e2"),
      previousRecordIds: ["r1"],
      changeKind: ChangeKind.Semantic,
      intentChangeId: I1,
    });
    expect(run(made)).toEqual([
      ledgerFinding(
        LedgerCode.IntentNotApproved,
        `record r2 cites ${I1}, which no intent change file holds`,
        at("r2", "b-r2"),
      ),
    ]);
  });

  it("a draft, an edited one and one whose signer was revoked are no ground; a retirement is not a signature of it", () => {
    const intent = intentOf("i1", ["*"]);
    const words = `record r2 cites ${I1}, which is a draft, or was edited after it was signed, or its signer was revoked: only a signed intent change counts`;
    const under = (sign1: (made: Made) => void, hash?: string): readonly LedgerFinding[] => {
      const made = fresh();
      sign1(made);
      sign(made, "r1", { itemId: CASE, parts: parts("e1"), cohorts: ["*"] });
      sign(made, "r2", {
        itemId: CASE,
        parts: parts("e2"),
        previousRecordIds: ["r1"],
        changeKind: ChangeKind.Semantic,
        intentChangeId: I1,
      });
      return run(made, intentsOf([intent, hash]));
    };
    const surface = intentSurfaceOf(intent);
    const entry = { itemId: I1, itemKind: "intent-change", surfaceHash: surface.hash };
    expect(under(() => undefined).map((one) => one.message)).toEqual([
      `[eval.intent-not-approved] ${words}`,
    ]);
    expect(under((made) => sign(made, "rx", entry), "other").map((one) => one.message)).toEqual([
      `[eval.intent-not-approved] ${words}`,
    ]);
    expect(
      under((made) => sign(made, "rx", entry, { signer: "revoked" })).map((one) => one.message),
    ).toEqual([`[eval.intent-not-approved] ${words}`]);
    expect(
      under((made) => sign(made, "rx", { ...entry, changeKind: ChangeKind.Retire })).map(
        (one) => one.message,
      ),
    ).toEqual([`[eval.intent-not-approved] ${words}`]);
    expect(under((made) => sign(made, "rx", entry))).toEqual([]);
    // an item signed twice: any live signature of the current content is enough
    expect(
      under((made) => {
        sign(made, "rw", { ...entry, surfaceHash: "z".repeat(64) });
        sign(made, "rx", entry);
      }),
    ).toEqual([]);
  });

  it("an intent change retired before the signature is no ground, one retired after it is, a revoked retirement does not retire", () => {
    const intent = intentOf("i1", ["*"]);
    const surface = intentSurfaceOf(intent);
    const entry = { itemId: I1, itemKind: "intent-change", surfaceHash: surface.hash };
    const build = (
      retireFirst: boolean,
      more: { signer?: "revoked"; batch?: boolean } = {},
    ): readonly LedgerFinding[] => {
      const made = fresh();
      sign(made, "ri", entry);
      sign(made, "r1", { itemId: CASE, parts: parts("e1"), cohorts: ["*"] });
      const retire = (): void => {
        sign(
          made,
          "rr",
          { ...entry, changeKind: ChangeKind.Retire, previousRecordIds: ["ri"] },
          more,
        );
      };
      if (retireFirst) retire();
      sign(made, "r2", {
        itemId: CASE,
        parts: parts("e2"),
        previousRecordIds: ["r1"],
        changeKind: ChangeKind.Semantic,
        intentChangeId: I1,
      });
      if (!retireFirst) retire();
      return run(made, intentsOf([intent]));
    };
    expect(build(true).map((one) => one.message)).toEqual([
      `[eval.intent-not-approved] record r2 cites ${I1}, which was retired before this signature`,
    ]);
    expect(build(false)).toEqual([]);
    expect(build(true, { signer: "revoked" })).toEqual([]);
    // the same batch: a retirement signed with the record is "before" it; a batch the ledger does not hold sorts first
    expect(build(true, { batch: false }).map((one) => one.code)).toEqual([
      LedgerCode.IntentNotApproved,
    ]);
  });

  it("an intent change retired in the very batch of the signature was retired before it; one in a batch the ledger does not hold sorts first", () => {
    const intent = intentOf("i1", ["*"]);
    const entry = {
      itemId: I1,
      itemKind: "intent-change",
      surfaceHash: intentSurfaceOf(intent).hash,
    };
    const made = fresh();
    sign(made, "ri", entry, { batch: false });
    sign(made, "r1", { itemId: CASE, parts: parts("e1"), cohorts: ["*"] }, { batch: false });
    const retire = sign(
      made,
      "rr",
      { ...entry, changeKind: ChangeKind.Retire, previousRecordIds: ["ri"] },
      { batch: false },
    );
    const later = sign(made, "r2", {
      itemId: CASE,
      parts: parts("e2"),
      previousRecordIds: ["r1"],
      changeKind: ChangeKind.Semantic,
      intentChangeId: I1,
    });
    expect(run(made, intentsOf([intent])).map((one) => one.code)).toEqual([
      LedgerCode.IntentNotApproved,
    ]);
    Object.assign(retire, { batch: later.batch });
    expect(run(made, intentsOf([intent])).map((one) => one.code)).toEqual([
      LedgerCode.IntentNotApproved,
    ]);
  });

  it("one of several earlier records guarding an invariant is enough to refuse a retirement over it", () => {
    for (const kind of [ChangeKind.Retire, ChangeKind.InvariantRetire]) {
      const made = fresh();
      sign(made, "r1", { itemId: CASE, parts: parts("e1"), cohorts: ["*"], isInvariant: true });
      sign(made, "r1b", { itemId: CASE, parts: parts("e1"), cohorts: ["*"] });
      sign(made, "r2", {
        itemId: CASE,
        previousRecordIds: ["r1", "r1b"],
        changeKind: kind,
        reason: "gone",
        parts: parts("e1"),
      });
      expect(
        run(made).map((one) => one.code),
        kind,
      ).toEqual(kind === ChangeKind.Retire ? [LedgerCode.IntentCoversInvariant] : []);
    }
  });

  it("the scope of the cited intent change must cover the cohorts the case had, and the finding lists both", () => {
    const made = fresh();
    const intent = intentOf("i1", ["region:eu", "plan:pro"]);
    signIntent(made, "ri", intent);
    sign(made, "r1", { itemId: CASE, parts: parts("e1"), cohorts: ["*", "region:us"] });
    sign(made, "r2", {
      itemId: CASE,
      parts: parts("e2"),
      previousRecordIds: ["r1"],
      changeKind: ChangeKind.Semantic,
      intentChangeId: I1,
      cohorts: ["region:eu"],
    });
    expect(run(made, intentsOf([intent]))).toEqual([
      ledgerFinding(
        LedgerCode.IntentScope,
        `record r2 changes expected of ${CASE} under ${I1}, whose scope (region:eu, plan:pro) does not cover the cohorts it had when it was approved (*, region:us)`,
        at("r2", "b-r2"),
      ),
    ]);
  });

  it("a case approved with no recorded cohorts was in the whole suite only", () => {
    const only = (cohorts: string[]): readonly string[] => {
      const made = fresh();
      const intent = intentOf("i1", cohorts);
      signIntent(made, "ri", intent);
      sign(made, "r1", { itemId: CASE, parts: parts("e1") });
      sign(made, "r2", {
        itemId: CASE,
        parts: parts("e2"),
        previousRecordIds: ["r1"],
        changeKind: ChangeKind.Semantic,
        intentChangeId: I1,
      });
      return run(made, intentsOf([intent])).map((one) => one.message);
    };
    expect(only(["*"])).toEqual([]);
    expect(only(["region:eu"])).toEqual([
      `[eval.intent-scope] record r2 changes expected of ${CASE} under ${I1}, whose scope (region:eu) does not cover the cohorts it had when it was approved (*)`,
    ]);
  });

  it("an invariant is refused in words, whether the earlier approval or the new one carries the flag", () => {
    for (const earlier of [false, true]) {
      const made = fresh();
      const intent = intentOf("i1", ["*"]);
      signIntent(made, "ri", intent);
      sign(made, "r1", {
        itemId: CASE,
        parts: parts("e1"),
        cohorts: ["*"],
        ...(earlier ? { isInvariant: true } : {}),
      });
      sign(made, "r2", {
        itemId: CASE,
        parts: parts("e2"),
        previousRecordIds: ["r1"],
        changeKind: ChangeKind.Semantic,
        intentChangeId: I1,
        cohorts: ["*"],
        isInvariant: true,
      });
      const found = run(made, intentsOf([intent])).filter(
        (one) => one.recordId === "r2" && one.message.includes("guards an invariant"),
      );
      expect(
        found.map((one) => one.message),
        String(earlier),
      ).toEqual([
        `[eval.intent-covers-invariant] record r2 changes expected of ${CASE}, which guards an invariant: no intent change covers an invariant`,
      ]);
    }
  });
});

describe("a case becoming an invariant, one condition at a time", () => {
  const LABELS = { tags: "t2", cohorts: "c2", isInvariant: "yes", security: "s2" };
  const becomes = (
    entry: Partial<ApprovalLedgerEntry>,
    before: Partial<ApprovalLedgerEntry> = {},
    later: Record<string, string> = LABELS,
  ): readonly string[] => {
    const made = fresh();
    sign(made, "r1", { itemId: CASE, parts: parts("e1"), cohorts: ["*"], ...before });
    sign(made, "r2", {
      itemId: CASE,
      parts: parts("e1", later),
      previousRecordIds: ["r1"],
      isInvariant: true,
      cohorts: ["*", "invariant:true"],
      ...entry,
    });
    return run(made).map((one) => one.code);
  };

  it("holds when only labels moved, the case is in every cohort it was in and it was no invariant", () => {
    expect(becomes({})).toEqual([]);
    for (const name of Object.keys(LABELS))
      expect(becomes({}, {}, { [name]: "moved" }), name).toEqual([]);
  });

  it("does not hold for a retirement, an unflagged record, an unrecorded cohort or an unknown move", () => {
    expect(becomes({ changeKind: ChangeKind.Retire })).toEqual([LedgerCode.IntentCoversInvariant]);
    expect(becomes({ isInvariant: undefined })).toEqual([LedgerCode.IntentRequired]);
    expect(becomes({ cohorts: undefined })).toEqual([LedgerCode.IntentCoversInvariant]);
    expect(becomes({ parts: undefined })).toEqual([LedgerCode.IntentCoversInvariant]);
    expect(becomes({}, {}, { expected: "e9" })).toEqual([LedgerCode.IntentCoversInvariant]);
    expect(becomes({}, {}, { ...LABELS, expected: "e9" })).toEqual([
      LedgerCode.IntentCoversInvariant,
    ]);
  });

  it("does not hold when an earlier approval was already an invariant or the case left a cohort", () => {
    expect(becomes({}, { isInvariant: true })).toEqual([LedgerCode.IntentCoversInvariant]);
    expect(becomes({}, { isInvariant: false })).toEqual([]);
    expect(becomes({ cohorts: ["invariant:true"] }, { cohorts: ["*", "region:eu"] })).toEqual([
      LedgerCode.IntentCoversInvariant,
    ]);
    expect(becomes({}, { cohorts: undefined })).toEqual([]);
    // one earlier record out of two decides
    const made = fresh();
    sign(made, "r1", { itemId: CASE, parts: parts("e1"), cohorts: ["*"] });
    sign(made, "r1b", { itemId: CASE, parts: parts("e1"), cohorts: ["*"], isInvariant: true });
    sign(made, "r2", {
      itemId: CASE,
      parts: parts("e1", LABELS),
      previousRecordIds: ["r1", "r1b"],
      isInvariant: true,
      cohorts: ["*", "invariant:true"],
    });
    expect(run(made).map((one) => one.code)).toContain(LedgerCode.IntentCoversInvariant);
  });
});

describe("an invariant retirement and a flag stripped, word for word", () => {
  const retire = (extra: Partial<ApprovalLedgerEntry>, flagged = true): readonly string[] => {
    const made = fresh();
    sign(made, "r1", {
      itemId: CASE,
      parts: parts("e1"),
      cohorts: ["*"],
      ...(flagged ? { isInvariant: true } : {}),
    });
    sign(made, "r2", {
      itemId: CASE,
      previousRecordIds: ["r1"],
      changeKind: ChangeKind.InvariantRetire,
      reason: "withdrawn",
      ...extra,
    });
    return run(made).map((one) => one.message);
  };

  it("says what is wrong with it", () => {
    expect(retire({})).toEqual([]);
    expect(retire({}, false)).toEqual([
      `[eval.intent-required] record r2 retires ${CASE} as an invariant, which guards none: an ordinary case is retired under an approved intent change`,
    ]);
    expect(retire({ intentChangeId: I1 })).toEqual([
      `[eval.intent-covers-invariant] record r2 retires ${CASE} as an invariant under ${I1}: no intent change covers an invariant`,
    ]);
    expect(retire({ reason: undefined })).toEqual([
      `[eval.intent-required] record r2 retires ${CASE} as an invariant with no reason: retiring an invariant says why`,
    ]);
    expect(retire({ reason: " " })).toHaveLength(1);
  });

  it("an invariant-retire of anything but a case that guards one is refused, an intent change and a judge too", () => {
    for (const itemId of ["judge:j", "intent-change:desk/i1", "suite-policy:s"]) {
      const made = fresh();
      sign(made, "r1", { itemId, parts: parts("e1") });
      sign(made, "r2", {
        itemId,
        previousRecordIds: ["r1"],
        changeKind: ChangeKind.InvariantRetire,
        reason: "x",
        isInvariant: true,
      });
      expect(
        run(made).map((one) => one.code),
        itemId,
      ).toEqual([LedgerCode.IntentRequired]);
    }
  });

  it("an invariant-retire over only retired records has nothing to retire and says nothing", () => {
    const made = fresh();
    sign(made, "r2", { itemId: CASE, changeKind: ChangeKind.Retire });
    sign(made, "r3", {
      itemId: CASE,
      previousRecordIds: ["r2"],
      changeKind: ChangeKind.InvariantRetire,
    });
    expect(run(made)).toEqual([]);
  });

  it("signing an invariant again without the flag says which records had it", () => {
    const made = fresh();
    sign(made, "r1", { itemId: CASE, parts: parts("e1"), cohorts: ["*"], isInvariant: true });
    sign(made, "r1b", { itemId: CASE, parts: parts("e1"), cohorts: ["*"] });
    sign(made, "r2", {
      itemId: CASE,
      parts: parts("e1"),
      cohorts: ["*"],
      previousRecordIds: ["r1", "r1b"],
    });
    expect(run(made).map((one) => one.message)).toEqual([
      `[eval.intent-covers-invariant] record r2 signs ${CASE} without the invariant flag record r1, r1b had: an invariant cannot be turned into an ordinary case`,
    ]);
  });

  it("a retirement is not a stripping, a flagged record is not, and neither is an unflagged earlier one", () => {
    const made = fresh();
    sign(made, "r1", { itemId: CASE, parts: parts("e1"), cohorts: ["*"], isInvariant: true });
    sign(made, "r2", {
      itemId: CASE,
      parts: parts("e1"),
      cohorts: ["*"],
      previousRecordIds: ["r1"],
      changeKind: ChangeKind.Retire,
      intentChangeId: I1,
    });
    expect(run(made).map((one) => one.code)).not.toContain(undefined);
    expect(run(made).some((one) => one.message.includes("without the invariant flag"))).toBe(false);
    const plain = fresh();
    sign(plain, "r1", { itemId: CASE, parts: parts("e1"), cohorts: ["*"] });
    sign(plain, "r2", {
      itemId: CASE,
      parts: parts("e1"),
      cohorts: ["*"],
      previousRecordIds: ["r1"],
    });
    expect(run(plain)).toEqual([]);
    const kept = fresh();
    sign(kept, "r1", { itemId: CASE, parts: parts("e1"), cohorts: ["*"], isInvariant: true });
    sign(kept, "r2", {
      itemId: CASE,
      parts: parts("e1"),
      cohorts: ["*"],
      previousRecordIds: ["r1"],
      isInvariant: true,
    });
    expect(run(kept)).toEqual([]);
  });
});

describe("which records the rules look at", () => {
  it("a record over retired predecessors only, or of a kind nothing guards, or with no earlier record, says nothing", () => {
    const made = fresh();
    sign(made, "r2", { itemId: CASE, changeKind: ChangeKind.Retire });
    sign(made, "r3", { itemId: CASE, previousRecordIds: ["r2"], changeKind: ChangeKind.Retire });
    sign(made, "j1", { itemId: "judge:j", parts: parts("e1") });
    sign(made, "j2", {
      itemId: "judge:j",
      previousRecordIds: ["j1"],
      changeKind: ChangeKind.Retire,
      parts: parts("e2"),
    });
    sign(made, "n1", { itemId: "case:desk/new", parts: parts("e1") });
    sign(made, "m1", {
      itemId: "case:desk/dangling",
      previousRecordIds: ["gone"],
      changeKind: ChangeKind.Retire,
    });
    expect(run(made)).toEqual([]);
  });

  it("a record that moved nothing semantic and is no retirement says nothing, one whose earlier parts are unknown does", () => {
    const made = fresh();
    sign(made, "r1", { itemId: CASE, parts: parts("e1"), cohorts: ["*"] });
    sign(made, "r2", {
      itemId: CASE,
      parts: parts("e1", { turns: "t2", hooks: "x" }),
      cohorts: ["*"],
      previousRecordIds: ["r1"],
    });
    expect(run(made)).toEqual([]);
    sign(made, "r3", { itemId: CASE, cohorts: ["*"], previousRecordIds: ["r2"] });
    expect(run(made).map((one) => one.recordId)).toEqual(["r3"]);
  });

  it("one record may replace several, and a replaced one without parts makes the whole change unknown wherever it stands", () => {
    for (const noPartsFirst of [true, false]) {
      const made = fresh();
      const known = { itemId: CASE, parts: parts("e1"), cohorts: ["*"] };
      sign(made, "r1", noPartsFirst ? { itemId: CASE, cohorts: ["*"] } : known);
      sign(made, "r1b", noPartsFirst ? known : { itemId: CASE, cohorts: ["*"] });
      sign(made, "r2", {
        itemId: CASE,
        parts: parts("e1"),
        cohorts: ["*"],
        previousRecordIds: ["r1", "r1b"],
      });
      expect(run(made).map((one) => one.message)).toEqual([
        `[eval.intent-required] record r2 changes it (the parts of the earlier approval are not recorded, so it counts as semantic) of ${CASE} and is signed as structural with no intent change: a change of what is right is signed under an approved intent change, whatever it is called`,
      ]);
    }
    const made = fresh();
    sign(made, "r1", { itemId: CASE, parts: parts("e1"), cohorts: ["*"] });
    sign(made, "r1b", { itemId: CASE, parts: parts("e1", { tools: "a" }), cohorts: ["*"] });
    sign(made, "r2", {
      itemId: CASE,
      parts: parts("e1", { tools: "b", pauses: "p" }),
      cohorts: ["*"],
      previousRecordIds: ["r1", "r1b"],
    });
    expect(run(made).map((one) => one.message)).toEqual([
      `[eval.intent-required] record r2 changes pauses, tools, pauses, tools of ${CASE} and is signed as structural with no intent change: a change of what is right is signed under an approved intent change, whatever it is called`,
    ]);
  });

  it("the records are read in the order they were signed, whatever order the ledger holds them in", () => {
    const made = fresh();
    const intent = intentOf("i1", ["*"]);
    const entry = {
      itemId: I1,
      itemKind: "intent-change",
      surfaceHash: intentSurfaceOf(intent).hash,
    };
    sign(made, "ri", entry);
    sign(made, "r1", { itemId: CASE, parts: parts("e1"), cohorts: ["*"] });
    sign(made, "rr", { ...entry, changeKind: ChangeKind.Retire, previousRecordIds: ["ri"] });
    sign(made, "r2", {
      itemId: CASE,
      parts: parts("e2"),
      previousRecordIds: ["r1"],
      changeKind: ChangeKind.Semantic,
      intentChangeId: I1,
      cohorts: ["*"],
    });
    for (const reversed of [false, true])
      expect(run(made, intentsOf([intent]), reversed).map((one) => one.message)).toEqual([
        `[eval.intent-not-approved] record r2 cites ${I1}, which was retired before this signature`,
      ]);
  });

  it("the findings come in the order of the records, the file findings after", () => {
    const made = fresh();
    sign(made, "r1", { itemId: CASE, parts: parts("e1"), cohorts: ["*"] });
    sign(made, "r2", { itemId: "case:desk/b", parts: parts("e1"), cohorts: ["*"] });
    sign(made, "r3", { itemId: CASE, parts: parts("e2"), previousRecordIds: ["r1"] });
    sign(made, "r4", { itemId: "case:desk/b", parts: parts("e2"), previousRecordIds: ["r2"] });
    const intents = intentsOf([intentOf("i1", [])]);
    expect(run(made, intents, true).map((one) => one.recordId ?? one.itemId)).toEqual(["r3", "r4"]);
    signIntent(made, "r5", intentOf("i1", []));
    expect(run(made, intents).map((one) => one.recordId ?? one.itemId)).toEqual(["r3", "r4", I1]);
  });
});

describe("an intent change is not edited once signed", () => {
  it("is found with the records it differs from, and a retirement or the same content is not", () => {
    const made = fresh();
    sign(made, "r1", { itemId: I1, itemKind: "intent-change", surfaceHash: "a".repeat(64) });
    sign(made, "r1b", { itemId: I1, itemKind: "intent-change", surfaceHash: "b".repeat(64) });
    sign(made, "r2", {
      itemId: I1,
      itemKind: "intent-change",
      surfaceHash: "a".repeat(64),
      previousRecordIds: ["r1", "r1b"],
    });
    expect(run(made)).toEqual([
      ledgerFinding(
        LedgerCode.IntentEdited,
        `record r2 signs ${I1} again with other content than record r1, r1b: an intent change is not edited once signed — a later meaning is a new intent change that supersedes it`,
        at("r2", "b-r2", I1),
      ),
    ]);
    const same = fresh();
    sign(same, "r1", { itemId: I1, itemKind: "intent-change", surfaceHash: "a".repeat(64) });
    sign(same, "r2", {
      itemId: I1,
      itemKind: "intent-change",
      surfaceHash: "a".repeat(64),
      previousRecordIds: ["r1"],
    });
    expect(run(same)).toEqual([]);
    const gone = fresh();
    sign(gone, "r1", { itemId: I1, itemKind: "intent-change", surfaceHash: "a".repeat(64) });
    sign(gone, "r2", {
      itemId: I1,
      itemKind: "intent-change",
      surfaceHash: "c".repeat(64),
      previousRecordIds: ["r1"],
      changeKind: ChangeKind.Retire,
    });
    expect(run(gone)).toEqual([]);
  });
});

describe("the intent change files themselves", () => {
  const files = (...all: IntentChange[]): Map<string, CurrentIntent> =>
    intentsOf(...all.map((one): [IntentChange] => [one]));

  it("a supersedes chain that loops is found at the id it comes back to, one that ends in no file at the id it names", () => {
    const a = intentOf("a", ["*"], { supersedes: "b" });
    const b = intentOf("b", ["*"], { supersedes: "a" });
    expect(run(fresh(), files(a, b))).toEqual([
      ledgerFinding(
        LedgerCode.IntentChain,
        "intent-change:desk/a: its supersedes chain loops at intent-change:desk/a",
        { itemId: "intent-change:desk/a" },
      ),
      ledgerFinding(
        LedgerCode.IntentChain,
        "intent-change:desk/b: its supersedes chain loops at intent-change:desk/b",
        { itemId: "intent-change:desk/b" },
      ),
    ]);
    const self = intentOf("s", ["*"], { supersedes: "s" });
    expect(run(fresh(), files(self)).map((one) => one.message)).toEqual([
      "[eval.intent-chain] intent-change:desk/s: its supersedes chain loops at intent-change:desk/s",
    ]);
    const c = intentOf("c", ["*"], { supersedes: "missing" });
    expect(run(fresh(), files(c))).toEqual([
      ledgerFinding(
        LedgerCode.IntentChain,
        "intent-change:desk/c: supersedes intent-change:desk/missing, which no intent change file of the workflow holds",
        { itemId: "intent-change:desk/c" },
      ),
    ]);
    // a loop that does not come back to the start
    const l1 = intentOf("l1", ["*"], { supersedes: "l2" });
    const l2 = intentOf("l2", ["*"], { supersedes: "l3" });
    const l3 = intentOf("l3", ["*"], { supersedes: "l2" });
    expect(run(fresh(), files(l1, l2, l3)).map((one) => one.message)).toEqual([
      "[eval.intent-chain] intent-change:desk/l1: its supersedes chain loops at intent-change:desk/l2",
      "[eval.intent-chain] intent-change:desk/l2: its supersedes chain loops at intent-change:desk/l2",
      "[eval.intent-chain] intent-change:desk/l3: its supersedes chain loops at intent-change:desk/l3",
    ]);
    const d = intentOf("d", ["*"], { supersedes: "e" });
    const e = intentOf("e", ["*"], { supersedes: "f" });
    const f = intentOf("f", ["*"]);
    expect(run(fresh(), files(d, e, f))).toEqual([]);
    // a chain of another workflow is another chain
    const other = intentOf("x", ["*"], { supersedes: "d", workflow: "other" });
    expect(run(fresh(), files(d, e, f, other)).map((one) => one.message)).toEqual([
      "[eval.intent-chain] intent-change:other/x: supersedes intent-change:other/d, which no intent change file of the workflow holds",
    ]);
  });

  it("an invariant in a scope is refused always, an empty scope only once it is signed, and the finding says which", () => {
    const empty = intentOf("e", []);
    const named = intentOf("n", ["invariant:true", "region:eu"]);
    expect(run(fresh(), files(empty))).toEqual([]);
    expect(run(fresh(), files(named)).map((one) => one.message)).toEqual([
      "[eval.intent-covers-invariant] intent-change:desk/n: its scope names invariant:true, an invariant: no evaluation outcome relaxes Path Scope, compensation, budgets, tenancy or PII",
    ]);
    const made = fresh();
    signIntent(made, "ri", empty);
    expect(run(made, files(empty))).toEqual([
      ledgerFinding(LedgerCode.IntentScope, "intent-change:desk/e: its scope names no cohort", {
        itemId: "intent-change:desk/e",
      }),
    ]);
    // signed at another content, or another item signed at this content: still a draft
    const other = fresh();
    sign(other, "ro", {
      itemId: I1,
      itemKind: "intent-change",
      surfaceHash: intentSurfaceOf(empty).hash,
    });
    sign(other, "rp", {
      itemId: "intent-change:desk/e",
      itemKind: "intent-change",
      surfaceHash: "z".repeat(64),
    });
    expect(run(other, files(empty))).toEqual([]);
  });
});

describe("what an intent change file says", () => {
  const where = { workflow: "desk", id: "i1" };
  const text = (more = ""): string =>
    `id: i1\nworkflow: desk\nstatement: now\nscope:\n  cohorts: ["*"]\n${more}`;

  it("reads a file, and says why it cannot", () => {
    expect(parseIntentChange(text(), where)).toEqual({
      ok: true,
      intent: { id: "i1", workflow: "desk", statement: "now", scope: { cohorts: ["*"] } },
    });
    expect(parseIntentChange("a: [", where)).toEqual({
      ok: false,
      reason: "is not YAML (YAMLParseError)",
    });
    expect(parseIntentChange("42", where)).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/^does not fit the intent change shape: \(file\) /u),
    });
    const two = parseIntentChange(
      "id: i1\nworkflow: desk\nscope: {cohorts: []}\nextra: 1\n",
      where,
    );
    expect(two).toMatchObject({
      reason: expect.stringMatching(/shape: statement .*; (?:\(file\)|extra) /u),
    });
    expect(parseIntentChange(text().replace("cohorts", "cohorts"), { ...where, id: "i2" })).toEqual(
      {
        ok: false,
        reason:
          "names desk/i1 but lies at desk/i2.intent.yaml: the folder is the workflow and the file name is the id",
      },
    );
    expect(parseIntentChange(text(), { ...where, workflow: "other" })).toMatchObject({
      ok: false,
    });
    const nested = parseIntentChange(text("evidence:\n  - mineRunId: ''\n"), where);
    expect(nested).toMatchObject({
      reason: expect.stringMatching(/shape: evidence\.0\.mineRunId /u),
    });
  });

  it("knows the cohorts of an invariant, by dimension or by the tag, in any case", () => {
    for (const cohort of [
      "invariant:true",
      "security:x",
      "path-scope:x",
      "compensation:x",
      "budget:x",
      "tenancy:x",
      "pii:x",
      "tag:security",
      "tag:Invariant",
      "TENANCY:x",
    ])
      expect(isInvariantCohort(cohort), cohort).toBe(true);
    for (const cohort of ["*", "region:eu", "tag", "tag:", "tag:region", "", "tag:x:security"])
      expect(isInvariantCohort(cohort), cohort).toBe(false);
  });

  it("covers a case that names the cohort, or the whole suite, and never an invariant", () => {
    const intent = intentOf("i", ["region:eu"]);
    expect(intentCovers(intent, ["*", "region:eu"])).toBe(true);
    expect(intentCovers(intent, ["*"])).toBe(false);
    expect(intentCovers(intent, ["region:us"])).toBe(false);
    expect(intentCovers(intentOf("i", ["*"]), ["region:us"])).toBe(true);
    expect(intentCovers(intentOf("i", []), ["*"])).toBe(false);
    expect(intentCovers(intentOf("i", ["*"]), ["tag:security"])).toBe(false);
  });
});

describe("the parts that moved", () => {
  it("are the semantic ones, sorted, whether changed, added or removed", () => {
    const before = parts("e1", { tags: "a", cohorts: "a", turns: "t" });
    const after = { turns: "t2", expected: "e1", tags: "b", security: "s", variants: "v" };
    expect(semanticMovesOf("case", before, after)).toEqual([
      "cohorts",
      "security",
      "tags",
      "variants",
    ]);
    expect(
      semanticMovesOf("suite-policy", { runs: "1", x: "1" }, { runs: "2", x: "2", cascade: "c" }),
    ).toEqual(["cascade", "runs"]);
    expect(semanticMovesOf("judge", { a: "1" }, { a: "2" })).toEqual([]);
    expect(semanticMovesOf("case", undefined, {})).toBeUndefined();
    expect(semanticMovesOf("case", {}, undefined)).toBeUndefined();
    for (const name of ["security", "expectedError", "turnTools"])
      expect(semanticMovesOf("case", {}, { [name]: "x" }), name).toEqual([name]);
    for (const name of [
      "ratchetNoiseFloor",
      "maxCostDelta",
      "maxTokenDelta",
      "maxLatencyDelta",
      "maxRetryRate",
      "pareto",
      "toolEvalMode",
      "slices",
      "sliceTolerance",
      "driftMinSamples",
      "judges",
      "tools",
    ])
      expect(semanticMovesOf("suite-policy", {}, { [name]: "x" }), name).toEqual([name]);
  });
});

describe("failure attribution carries the drafts that agree", () => {
  const draft = (id: string, cohorts: string[], withEvidence: boolean) => ({
    id: `intent-change:desk/${id}`,
    intent: intentOf(id, cohorts, {
      ...(withEvidence
        ? {
            evidence: [{ mineRunId: `m-${id}`, clusterId: "c", executionIds: [id], summary: "s" }],
          }
        : {}),
    }),
  });

  it("lists their ids in order and the evidence of each, none for one with no evidence", () => {
    const base = {
      manifestChanged: true,
      expectation: ExpectationChange.Unchanged,
      cohorts: ["*", "region:eu"],
    };
    const got = attributeFailure({
      ...base,
      drafts: [
        draft("b", ["*"], true),
        draft("c", ["region:eu"], false),
        draft("a", ["*"], true),
        draft("z", ["region:us"], true),
      ],
    });
    expect(got).toEqual({
      kind: FailureAttribution.RegressionDetected,
      intentDriftSuspected: {
        intentChangeIds: ["intent-change:desk/a", "intent-change:desk/b", "intent-change:desk/c"],
        evidence: [
          { mineRunId: "m-b", clusterId: "c", executionIds: ["b"], summary: "s" },
          { mineRunId: "m-a", clusterId: "c", executionIds: ["a"], summary: "s" },
        ],
      },
    });
    expect(attributeFailure({ ...base, drafts: [draft("c", ["region:eu"], false)] })).toEqual({
      kind: FailureAttribution.RegressionDetected,
      intentDriftSuspected: { intentChangeIds: ["intent-change:desk/c"], evidence: [] },
    });
  });
});

describe("the draft an intent change proposal makes", () => {
  const proposal = (routeSignature: string, lastSeen = "2026-11-30T10:00:00Z") => ({
    status: "draft" as const,
    workflow: "desk",
    routeSignature,
    route: ["a", "b"],
    evidence: {
      negativeFeedback: 3,
      toolApprovalCorrections: 2,
      firstSeen: "2026-11-01T00:00:00Z",
      lastSeen,
      executionIds: ["e1", "e2"],
    },
  });

  it("names the route and the day, and says the rest in words", () => {
    const draft = intentDraftOf(proposal("Refund -> Approve"), "mine-9");
    expect(draft).toEqual({
      id: "refund-approve-2026-11-30",
      workflow: "desk",
      statement: "TODO: say in plain words what the task now means on route Refund -> Approve",
      scope: { cohorts: [], nodes: ["a", "b"] },
      evidence: [
        {
          mineRunId: "mine-9",
          clusterId: "desk/Refund -> Approve",
          executionIds: ["e1", "e2"],
          summary:
            "3 negative feedback and 2 corrections from 2026-11-01T00:00:00Z to 2026-11-30T10:00:00Z",
        },
      ],
    });
  });

  it("slugs the route: runs of other characters are one hyphen, none at the ends, and the cut leaves none at its end", () => {
    const id = (route: string): string => intentDraftOf(proposal(route), "m").id;
    expect(id("--A!!b__c--")).toBe("a-b-c-2026-11-30");
    expect(id("!!!")).toBe("2026-11-30");
    expect(id("")).toBe("2026-11-30");
    expect(id("a".repeat(27) + "-bbbb")).toBe(`${"a".repeat(27)}-2026-11-30`);
    expect(id("a".repeat(30))).toBe(`${"a".repeat(28)}-2026-11-30`);
    expect(id("x-")).toBe("x-2026-11-30");
  });

  it("is written under its workflow's folder, the keys in the order a reader meets them", () => {
    expect(intentPathOf({ workflow: "desk", id: "i1" })).toBe(
      "eval-suites/intent-changes/desk/i1.intent.yaml",
    );
    const plain = intentOf("i1", ["*"]);
    expect(intentTextOf(plain)).toBe(
      'id: i1\nworkflow: desk\nstatement: refunds over 100 need a manager now\nscope:\n  cohorts:\n    - "*"\n',
    );
    const full = intentOf("i2", ["*"], {
      supersedes: "i1",
      evidence: [{ mineRunId: "m", clusterId: "c", executionIds: ["e"], summary: "s" }],
    });
    const text = intentTextOf(full);
    expect(text).toContain("evidence:");
    expect(text.endsWith("supersedes: i1\n")).toBe(true);
    expect(text.indexOf("evidence:")).toBeLessThan(text.indexOf("supersedes:"));
    expect(intentTextOf(intentOf("i3", ["*"], { supersedes: "i1" }))).not.toContain("evidence");
    expect(
      intentTextOf(
        intentOf("i4", ["*"], {
          evidence: [{ mineRunId: "m", clusterId: "c", executionIds: ["e"], summary: "s" }],
        }),
      ),
    ).not.toContain("supersedes");
  });
});
