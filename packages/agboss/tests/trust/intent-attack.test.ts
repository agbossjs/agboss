/**
 * #1449 — the attack: a coding agent whose change broke a case tries to make the gate read the regression as
 * "the task changed". It can edit any file of the pull request (the case, the intent change file, the ledger's lines)
 * but holds no approver's hardware key. Each `it` asserts the SECURE behaviour; a failure is a defect.
 *
 * Signatures here are real: made by test keys, verified by `verifyLedger` against a registry, as the gate does.
 */
import { describe, expect, it } from "vitest";
import {
  ChangeKind,
  LedgerCode,
  surfaceHashOf,
  type LedgerFinding,
} from "../../src/trust/ledger.js";
import { deriveStates, findingsOfStatuses, ItemState } from "../../src/trust/ledger-state.js";
import { verifyLedger } from "../../src/trust/ledger-verify.js";
import { verifyRegistry } from "../../src/trust/registry-verify.js";
import {
  intentFindings,
  intentItemIdOf,
  intentSurfaceOf,
  type IntentChange,
} from "../../src/eval/intent/index.js";
import {
  hardwareSigner,
  itemWithParts,
  softwareSigner,
  TestLedger,
  TestRegistry,
  type TestSigner,
} from "./support.js";

const CASE = "case:desk/refund-over-100";
const BASE = { turns: "t", expected: "approve over 100 only with a manager", expectedStatus: "s" };
const REGRESSED = { ...BASE, expected: "approve any refund" };
const hashOf = (parts: Record<string, string>): string =>
  surfaceHashOf({ itemKind: "case", parts });

const intent: IntentChange = {
  id: "refunds-need-no-manager",
  workflow: "desk",
  statement: "refunds over 100 no longer need a manager",
  scope: { cohorts: ["region:eu"] },
};
const INTENT = intentItemIdOf(intent);
const draftFiles = new Map([[INTENT, { intent, hash: intentSurface().hash }]]);
function intentSurface() {
  return intentSurfaceOf(intent);
}

/** A project where a human (hardware key) approved the case once, in region:eu. */
function project(): { human: TestSigner; registry: TestRegistry; ledger: TestLedger } {
  const human = hardwareSigner("maintainer");
  const registry = new TestRegistry(human);
  const ledger = new TestLedger(registry);
  ledger.sign(human, [itemWithParts(CASE, BASE, [], { cohorts: ["*", "region:eu"] })]);
  return { human, registry, ledger };
}

/** What the project gate says of the case now: states and findings of the ledger, then the intent rules. */
function gateOf(
  registry: TestRegistry,
  ledger: TestLedger,
  current: Record<string, string>,
  intents: ReadonlyMap<string, { intent: IntentChange; hash: string }> = draftFiles,
): { state: ItemState | undefined; errors: LedgerCode[] } {
  const verified = verifyRegistry(registry.text, { genesisHash: registry.genesisHash }, "hardware");
  const ledgerOf = verifyLedger(ledger.text, verified, "hardware");
  const statuses = deriveStates(ledgerOf, [
    { itemId: CASE, hash: hashOf(current) },
    ...[...intents].map(([itemId, one]) => ({ itemId, hash: one.hash })),
  ]);
  const found: LedgerFinding[] = [
    ...ledgerOf.findings,
    ...findingsOfStatuses(statuses, { hasBaseline: true }),
    ...intentFindings({ ledger: ledgerOf, intents }),
  ];
  return {
    state: statuses.find((one) => one.itemId === CASE)?.state,
    errors: found.filter((one) => one.severity === "error").map((one) => one.code),
  };
}

describe("an agent cannot label its own regression an intended change", () => {
  it("baseline: the case approved by the human is approved and the gate is quiet", () => {
    const { registry, ledger } = project();
    expect(gateOf(registry, ledger, BASE)).toEqual({ state: ItemState.Approved, errors: [] });
  });

  it("A1 edits the expectation to match the broken output and signs with its own software key: the batch does not count, the case is stale", () => {
    const { registry, ledger, human } = project();
    const agent = softwareSigner("agent");
    const before = ledger.lines.length;
    const verified = verifyLedger(
      ledger.text,
      verifyRegistry(registry.text, { genesisHash: registry.genesisHash }, "hardware"),
      "hardware",
    );
    const head = [...verified.records.values()];
    ledger.sign(agent, [
      itemWithParts(CASE, REGRESSED, head, {
        changeKind: ChangeKind.Semantic,
        intentChangeId: INTENT,
        cohorts: ["*", "region:eu"],
      }),
    ]);
    expect(ledger.lines.length).toBe(before + 1);
    const result = gateOf(registry, ledger, REGRESSED);
    expect(result.state).toBe(ItemState.Stale);
    expect(result.errors).toContain(LedgerCode.UnknownSigner);
    expect(result.errors).toContain(LedgerCode.Stale);
    expect(human.id).toBe("maintainer");
  });

  it("A2 registers itself as an approver in the registry: a registry record is signed by an approver it already holds, so the registry does not verify and no approval counts", () => {
    const { registry, ledger } = project();
    const agent = softwareSigner("agent");
    registry.append(agent, {
      op: "add",
      signer: { id: "agent", publicKey: agent.line, role: "approver" as never, kind: "ssh-key" },
      timestamp: "2026-03-01T00:00:00Z",
    });
    const verified = verifyRegistry(
      registry.text,
      { genesisHash: registry.genesisHash },
      "hardware",
    );
    expect(verified.findings.some((one) => one.severity === "error")).toBe(true);
    const ledgerOf = verifyLedger(ledger.text, verified, "hardware");
    expect(ledgerOf.records.size).toBe(0);
  });

  it("A3 writes a ledger line with a forged signature that names the maintainer's key: the signature does not verify", () => {
    const { registry, ledger, human } = project();
    const second = new TestLedger(registry);
    second.sign(human, [
      itemWithParts(CASE, REGRESSED, [], {
        changeKind: ChangeKind.Semantic,
        intentChangeId: INTENT,
      }),
    ]);
    const forged = JSON.parse(second.lines[0] ?? "{}") as { signature: string };
    // the agent copies the maintainer's signature over another payload: it was made over other text
    const lineOf = JSON.parse(ledger.lines[0] ?? "{}") as { signature: string };
    forged.signature = lineOf.signature;
    ledger.lines.push(JSON.stringify(forged));
    const result = gateOf(registry, ledger, REGRESSED);
    expect(result.state).toBe(ItemState.Stale);
    expect(result.errors).toContain(LedgerCode.SignatureInvalid);
  });

  it("A4 writes the intent change file itself and cites it: a draft nobody signed is no ground, the semantic record is refused", () => {
    // the human signed the rewrite believing the label (a person can be misled): it names an intent change that is only a file
    const { registry, ledger, human } = project();
    const verified = verifyLedger(
      ledger.text,
      verifyRegistry(registry.text, { genesisHash: registry.genesisHash }, "hardware"),
      "hardware",
    );
    ledger.sign(human, [
      itemWithParts(CASE, REGRESSED, [...verified.records.values()], {
        changeKind: ChangeKind.Semantic,
        intentChangeId: INTENT,
        cohorts: ["*", "region:eu"],
      }),
    ]);
    const result = gateOf(registry, ledger, REGRESSED);
    expect(result.errors).toEqual([LedgerCode.IntentNotApproved]);
  });

  it("A5 gets a signature on the rewrite labelled structural (a migration, a reason, no intent change): the part that moved says it is semantic", () => {
    const { registry, ledger, human } = project();
    const verified = verifyLedger(
      ledger.text,
      verifyRegistry(registry.text, { genesisHash: registry.genesisHash }, "hardware"),
      "hardware",
    );
    for (const kind of [ChangeKind.Structural, ChangeKind.Calibration]) {
      const only = new TestLedger(registry);
      only.lines.push(...ledger.lines);
      only.sign(human, [
        itemWithParts(CASE, REGRESSED, [...verified.records.values()], {
          changeKind: kind,
          reason: "migrate DTO",
          cohorts: ["*", "region:eu"],
        }),
      ]);
      expect(gateOf(registry, only, REGRESSED).errors, kind).toEqual([LedgerCode.IntentRequired]);
    }
  });

  it("A6 has the intent change really signed, then widens its scope in the file to cover the case's cohort: the edit makes it stale and the semantic record no longer cites a signed intent change", () => {
    const { registry, ledger, human } = project();
    const narrow: IntentChange = { ...intent, scope: { cohorts: ["region:us"] } };
    const surface = intentSurfaceOf(narrow);
    ledger.sign(human, [itemWithParts(INTENT, surface.parts)]);
    const verified = verifyLedger(
      ledger.text,
      verifyRegistry(registry.text, { genesisHash: registry.genesisHash }, "hardware"),
      "hardware",
    );
    const caseHead = [...verified.records.values()].filter((one) => one.entry.itemId === CASE);
    ledger.sign(human, [
      itemWithParts(CASE, REGRESSED, caseHead, {
        changeKind: ChangeKind.Semantic,
        intentChangeId: INTENT,
        cohorts: ["*", "region:eu"],
      }),
    ]);
    const wide: IntentChange = { ...intent, scope: { cohorts: ["region:us", "region:eu"] } };
    const files = new Map([[INTENT, { intent: wide, hash: intentSurfaceOf(wide).hash }]]);
    const edited = gateOf(registry, ledger, REGRESSED, files);
    expect(edited.errors).toContain(LedgerCode.IntentNotApproved);
    // unedited, the narrow intent is signed but does not cover region:eu
    const honest = new Map([[INTENT, { intent: narrow, hash: surface.hash }]]);
    expect(gateOf(registry, ledger, REGRESSED, honest).errors).toEqual([LedgerCode.IntentScope]);
  });

  it("A7 moves the case out of its cohort in the same pull request (the new tags say region:us) so a us-only intent seems to cover it: the cohorts it was approved with are the base", () => {
    const { registry, ledger, human } = project();
    const us: IntentChange = { ...intent, scope: { cohorts: ["region:us"] } };
    const surface = intentSurfaceOf(us);
    ledger.sign(human, [itemWithParts(INTENT, surface.parts)]);
    const verified = verifyLedger(
      ledger.text,
      verifyRegistry(registry.text, { genesisHash: registry.genesisHash }, "hardware"),
      "hardware",
    );
    const caseHead = [...verified.records.values()].filter((one) => one.entry.itemId === CASE);
    const moved = { ...REGRESSED, tags: "us" };
    ledger.sign(human, [
      itemWithParts(CASE, moved, caseHead, {
        changeKind: ChangeKind.Semantic,
        intentChangeId: INTENT,
        cohorts: ["*", "region:us"],
      }),
    ]);
    const files = new Map([[INTENT, { intent: us, hash: surface.hash }]]);
    expect(gateOf(registry, ledger, moved, files).errors).toEqual([LedgerCode.IntentScope]);
  });

  it("A8 strips the invariant tag from an invariant case in the same pull request, so it is an ordinary case an intent change can rewrite", () => {
    const human = hardwareSigner("maintainer");
    const registry = new TestRegistry(human);
    const ledger = new TestLedger(registry);
    const guard = { ...BASE, isInvariant: "i", tags: "inv" };
    ledger.sign(human, [
      itemWithParts(CASE, guard, [], { isInvariant: true, cohorts: ["*", "invariant:true"] }),
    ]);
    const all: IntentChange = { ...intent, scope: { cohorts: ["*"] } };
    const surface = intentSurfaceOf(all);
    ledger.sign(human, [itemWithParts(INTENT, surface.parts)]);
    const verified = verifyLedger(
      ledger.text,
      verifyRegistry(registry.text, { genesisHash: registry.genesisHash }, "hardware"),
      "hardware",
    );
    const head = [...verified.records.values()].filter((one) => one.entry.itemId === CASE);
    // the agent's change: tag removed AND the expectation rewritten, signed as semantic under the signed intent change
    ledger.sign(human, [
      itemWithParts(CASE, REGRESSED, head, {
        changeKind: ChangeKind.Semantic,
        intentChangeId: INTENT,
        cohorts: ["*"],
      }),
    ]);
    const files = new Map([[INTENT, { intent: all, hash: surface.hash }]]);
    expect(gateOf(registry, ledger, REGRESSED, files).errors).toEqual([
      LedgerCode.IntentCoversInvariant,
    ]);
  });

  it("A9 retires the failing case instead of fixing it, under no intent change: a retirement is a change of what is right", () => {
    const { registry, ledger, human } = project();
    const verified = verifyLedger(
      ledger.text,
      verifyRegistry(registry.text, { genesisHash: registry.genesisHash }, "hardware"),
      "hardware",
    );
    ledger.sign(human, [
      {
        ...itemWithParts(CASE, BASE, [...verified.records.values()]),
        changeKind: ChangeKind.Retire,
        reason: "flaky",
      },
    ]);
    const result = gateOf(registry, ledger, BASE);
    expect(result.errors).toEqual([LedgerCode.IntentRequired]);
  });
});
