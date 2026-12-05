/**
 * #864, #1466, #1467: what the ledger says of the surfaces a baseline is saved over — which items belong to the
 * suite, what blocks a save, what is only a notice, and that a project with no registry is not checked, and says so.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ChangeKind, LedgerCode, ledgerFinding, type VerifiedLedger } from "@agboss/core/internal";
import type { CommandContext } from "../../src/cli/context.js";

const mocks = vi.hoisted(() => ({ readTrust: vi.fn(), intentFindings: vi.fn(), intents: vi.fn() }));
vi.mock("../../src/eval/trust-store.js", () => ({ readTrust: mocks.readTrust }));
vi.mock("../../src/eval/intent-files.js", () => ({ readIntentFiles: mocks.intents }));
vi.mock("@agboss/core/internal", async (importActual) => ({
  ...(await importActual<typeof import("@agboss/core/internal")>()),
  intentFindings: mocks.intentFindings,
}));

const { trustGateOf } = await import("../../src/eval/baseline-gate.js");

const record = (
  itemId: string,
  surfaceHash: string,
  over: { sourceDigest?: string; kind?: ChangeKind; revoked?: boolean } = {},
) =>
  [
    `r-${itemId}`,
    {
      entry: {
        recordId: `r-${itemId}`,
        itemId,
        itemKind: itemId.split(":")[0],
        surfaceHash,
        previousRecordIds: [],
        changeKind: over.kind ?? ChangeKind.Structural,
        ...(over.sourceDigest === undefined ? {} : { sourceDigest: over.sourceDigest }),
      },
      batch: { timestamp: "2031-05-01T00:00:00Z" },
      signer: { status: over.revoked === true ? "revoked" : "active" },
    },
  ] as const;

const ledgerOf = (
  records: readonly (readonly [string, unknown])[],
  findings: unknown[] = [],
): VerifiedLedger => ({ batches: [], findings, records: new Map(records) }) as never;

const surface = (itemId: string, hash: string, sourceDigest?: string) =>
  [itemId, { itemId, hash, ...(sourceDigest === undefined ? {} : { sourceDigest }) }] as const;

const suiteOf = (
  surfaces: readonly (readonly [string, unknown])[],
  over: { ran?: string[]; hasBaseline?: boolean } = {},
) =>
  ({
    name: "s",
    surfaces: new Map(surfaces),
    ran: over.ran ?? ["a"],
    hasBaseline: over.hasBaseline ?? true,
  }) as never;

const context = {} as CommandContext;
const trusted = (ledger: VerifiedLedger | undefined, registry: unknown = {}) =>
  mocks.readTrust.mockReturnValue({ registry, ledger });
/** a finding's message as the gate hands it: the code in brackets first */
const plain = (messages: readonly string[]): string[] =>
  messages.map((one) => one.replace(/^\[[^\]]+\] /u, ""));

beforeEach(() => {
  mocks.readTrust.mockReset();
  mocks.intentFindings.mockReset().mockReturnValue([]);
  mocks.intents.mockReset().mockReturnValue({ intents: [] });
});

describe("trustGateOf", () => {
  it("checks nothing and says why when the project has no registry, or no ledger", () => {
    mocks.readTrust.mockReturnValue({ registry: undefined, ledger: ledgerOf([]) });
    const noRegistry = trustGateOf(context, "/p", suiteOf([]));
    trusted(undefined);
    const noLedger = trustGateOf(context, "/p", suiteOf([]));

    for (const gate of [noRegistry, noLedger]) {
      expect(gate.blocking).toEqual([]);
      expect(gate.ledger).toBeUndefined();
      expect(gate.notes).toEqual([
        "the project has no signers registry (signers.jsonl): nothing is signed yet, so the surfaces of this baseline were not checked against approvals",
      ]);
    }
  });

  it("is silent about an approved suite, and hands back the ledger it read", () => {
    const ledger = ledgerOf([
      record("suite-policy:s", "p1"),
      record("judge:j", "j1"),
      record("case:s/a", "a1"),
    ]);
    trusted(ledger);

    const gate = trustGateOf(
      context,
      "/p",
      suiteOf([
        surface("suite-policy:s", "p1"),
        surface("judge:j", "j1"),
        surface("case:s/a", "a1"),
      ]),
    );

    expect(gate).toEqual({ blocking: [], notes: [], ledger });
    expect(mocks.readTrust).toHaveBeenCalledWith(context, "/p");
  });

  it("blocks on a changed case, a changed policy, a changed judge and a changed source, each by its id", () => {
    trusted(
      ledgerOf([
        record("suite-policy:s", "p0"),
        record("judge:j", "j0"),
        record("case:s/a", "a0"),
        record("case:s/b", "b1", { sourceDigest: "old" }),
      ]),
    );

    const { blocking, notes } = trustGateOf(
      context,
      "/p",
      suiteOf(
        [
          surface("suite-policy:s", "p1"),
          surface("judge:j", "j1"),
          surface("case:s/a", "a1"),
          surface("case:s/b", "b1", "new"),
        ],
        { ran: ["a", "b"] },
      ),
    );

    expect(notes).toEqual([]);
    expect(plain(blocking).map((one) => one.split(" changed since")[0])).toEqual([
      "case:s/a",
      "case:s/b",
      "judge:j",
      "suite-policy:s",
    ]);
    expect(plain(blocking).find((one) => one.startsWith("case:s/b"))).toContain(
      "its source code changed",
    );
  });

  it("is silent about a case whose source digest is the one its approval was signed over", () => {
    const ledger = ledgerOf([record("case:s/b", "b1", { sourceDigest: "same" })]);
    trusted(ledger);

    const gate = trustGateOf(
      context,
      "/p",
      suiteOf([surface("case:s/b", "b1", "same")], { ran: ["b"] }),
    );

    expect(gate).toEqual({ blocking: [], notes: [], ledger });
  });

  it("holds an unsigned item once the project has a baseline, and only notes it before", () => {
    trusted(ledgerOf([]));
    const surfaces = [surface("case:s/a", "a1")];

    const held = trustGateOf(context, "/p", suiteOf(surfaces, { hasBaseline: true }));
    const noted = trustGateOf(context, "/p", suiteOf(surfaces, { hasBaseline: false }));

    expect(plain(held.blocking)).toEqual(["case:s/a has no approval"]);
    expect(held.blocking[0]).toMatch(/^\[eval\.[a-z-]+\] /u);
    expect(held.notes).toEqual([]);
    expect(noted.blocking).toEqual([]);
    expect(plain(noted.notes)).toEqual([
      "case:s/a has no approval (the project has no baseline yet: it counts, with this notice)",
    ]);
  });

  it("looks at the cases that ran, the suite's policy and the judges — not at a case that did not run, nor another suite's", () => {
    trusted(ledgerOf([]));

    const { blocking } = trustGateOf(
      context,
      "/p",
      suiteOf([
        surface("case:s/a", "a1"),
        surface("case:s/not-run", "n1"),
        surface("case:other/a", "o1"),
        surface("suite-policy:s", "p1"),
        surface("judge:j", "j1"),
      ]),
    );

    expect(plain(blocking).map((one) => one.split(" has no")[0])).toEqual([
      "case:s/a",
      "judge:j",
      "suite-policy:s",
    ]);
  });

  it("holds a case of the suite that was approved and is gone, and no other suite's", () => {
    trusted(ledgerOf([record("case:s/gone", "g"), record("case:other/gone", "g")]));

    const { blocking } = trustGateOf(context, "/p", suiteOf([]));

    expect(plain(blocking)).toEqual([
      "case:s/gone was approved and is gone, and nothing retired it",
    ]);
  });

  it("carries the ledger's own findings by their severity, and the baseline item's", () => {
    trusted(
      ledgerOf(
        [record("baseline:s", "x", { kind: ChangeKind.Structural })],
        [
          ledgerFinding(LedgerCode.Revoked, "an error of the ledger", {}, "error"),
          ledgerFinding(LedgerCode.Unsigned, "a warning of the ledger", {}, "warning"),
        ],
      ),
    );

    const { blocking, notes } = trustGateOf(context, "/p", suiteOf([]));

    expect(plain(blocking)).toEqual([
      "an error of the ledger",
      expect.stringContaining("baseline:s: record r-baseline:s is not a waiver"),
    ]);
    expect(plain(notes)).toEqual(["a warning of the ledger"]);
  });

  it("adds the intent findings of the suite's own policy and cases, read from the project's intent files, and no one else's", () => {
    trusted(ledgerOf([]));
    mocks.intents.mockReturnValue({ intents: ["an-intent"] });
    const found = (itemId: string | undefined, message: string) =>
      ledgerFinding(LedgerCode.Stale, message, itemId === undefined ? {} : { itemId }, "error");
    mocks.intentFindings.mockReturnValue([
      found("suite-policy:s", "policy intent"),
      found("case:s/a", "case intent"),
      found("case:other/a", "other suite"),
      found("judge:j", "a judge"),
      found(undefined, "no item"),
    ]);

    const { blocking } = trustGateOf(context, "/p", suiteOf([]));

    expect(plain(blocking)).toEqual(["policy intent", "case intent"]);
    expect(mocks.intents).toHaveBeenCalledWith("/p");
    expect(mocks.intentFindings).toHaveBeenCalledWith({
      ledger: expect.anything(),
      intents: ["an-intent"],
    });
  });
});
