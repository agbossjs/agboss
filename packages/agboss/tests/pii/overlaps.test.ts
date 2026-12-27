/** Review 0.1.4: of two values that overlap the longer is masked whole, and what it leaves of the other is masked too. */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { PiiAction, type AnyPiiAction } from "../../src/pii/actions.js";
import { PiiKind } from "../../src/pii/kinds.js";
import { maskedText, type PiiFinding } from "../../src/pii/masking.js";
import { withSafeParts } from "../../src/pii/overlap-actions.js";
import { withoutOverlaps } from "../../src/pii/overlaps.js";
import { revealedText } from "../../src/pii/tokens.js";

const found = (
  start: number,
  end: number,
  label: string,
  action: AnyPiiAction = PiiAction.mask(),
  rank = 0,
): PiiFinding => ({ start, end, label, action, policy: `${label}-pii-policy`, key: "k", rank });

const NAMED = "Alice Smith, 12 Long Street";
const spans = (findings: readonly PiiFinding[]): string[] =>
  findings.map(({ start, end, label }) => `${label}:${String(start)}-${String(end)}`);

describe("overlapping values", () => {
  it("nothing of the shorter one stays clear", () => {
    const findings = withoutOverlaps([found(0, 11, "name"), found(6, 27, "address")]);
    expect(spans(findings)).toEqual(["name:0-6", "address:6-27"]);
    expect(maskedText(NAMED, findings, {}).text).toBe("<name><address>");
  });

  it("a value the longer one covers is that one's; one between two longer ones keeps the gap", () => {
    expect(spans(withoutOverlaps([found(2, 5, "in"), found(0, 9, "out")]))).toEqual(["out:0-9"]);
    // "a" is the longest, "b" next: "c" lies over the gap between them and past the end
    const findings = [found(0, 10, "a"), found(12, 20, "b"), found(8, 15, "c")];
    expect(spans(withoutOverlaps(findings))).toEqual(["a:0-10", "c:10-12", "b:12-20"]);
  });

  it("a part of a value is never shown in part, and a part of a token is a token of its own", () => {
    const partly = withoutOverlaps([
      found(0, 11, "name", PiiAction.mask({ keepLast: 8 })),
      found(6, 27, "address"),
    ]);
    expect(maskedText(NAMED, partly, {}).text).toBe("<name><address>");
    const tokens = withoutOverlaps([
      found(0, 11, "name", PiiAction.tokenize()),
      found(6, 27, "address", PiiAction.tokenize()),
    ]);
    const masked = maskedText(NAMED, tokens, {});
    expect(masked.text).toMatch(/^<name:[0-9a-f]+><address:[0-9a-f]+>$/);
    expect(revealedText(masked.text, masked.tokens).text).toBe(NAMED);
  });

  it("a blocked value that is only partly covered is still refused", () => {
    const findings = withoutOverlaps([
      found(0, 11, "name", PiiAction.block()),
      found(6, 27, "address"),
    ]);
    expect(maskedText(NAMED, findings, {}).blocked.map(({ label }) => label)).toEqual(["name"]);
  });

  it("a blocked value inside a longer one, or found in the same place by another policy, is refused", () => {
    const line = "Payment: 4111 1111 1111 1111 exp 1/30";
    for (const cover of [
      found(0, line.length, "line"),
      found(9, 28, "named", PiiAction.mask(), -1),
    ]) {
      const findings = withoutOverlaps([cover, found(9, 28, "card", PiiAction.block(), 5)]);
      const { blocked, text } = maskedText(line, findings, {});
      expect(blocked.map(({ label }) => label)).toEqual(["card"]);
      expect(text).not.toContain("1111");
    }
  });

  it("a value shown in part shows nothing of another inside it, before it or in the same place", () => {
    const line = "Payment: ssn 123-45-6789";
    const keepLast = PiiAction.mask({ keepLast: 4 });
    for (const other of [found(13, 24, "ssn"), found(0, 24, "same"), found(0, 14, "head")]) {
      const findings = withoutOverlaps([found(0, line.length, "line", keepLast, -1), other]);
      expect(maskedText(line, findings, {}).text).not.toMatch(/\d/);
    }
    // two policies that show the same part of the same value agree
    const twice = [
      found(13, 24, "ssn", keepLast),
      found(13, 24, "id", PiiAction.mask({ keepLast: 4 }), 1),
    ];
    expect(maskedText(line, withoutOverlaps(twice), {}).text).toBe("Payment: ssn •••• 6789");
  });

  it("a phone's pattern inside a card or an IBAN is no phone: its rule does not count there", () => {
    const line = "Card 4111 1111 1111 1111";
    const card = {
      ...found(5, 24, "card", PiiAction.mask({ keepLast: 4 }), 5),
      kind: PiiKind.CardNumber,
    };
    for (const action of [PiiAction.mask(), PiiAction.block()]) {
      const phone = { ...found(5, 24, "phone", action, 12), kind: PiiKind.Phone };
      const { text, blocked } = maskedText(line, withoutOverlaps([phone, card]), {});
      expect([text, blocked]).toEqual(["Card •••• 1111", []]);
      // one that goes past the card's end is one
      const past = maskedText(`${line}2`, withoutOverlaps([{ ...phone, end: 25 }, card]), {});
      expect(past.text).not.toMatch(/\d/);
    }
  });

  it("a finding of no length is none", () => {
    expect(withoutOverlaps([found(3, 3, "none")])).toEqual([]);
    // zero-length finding inside a MaskPart does not downgrade it to full Mask
    const kept = withoutOverlaps([
      found(0, 10, "a", PiiAction.mask({ keepLast: 4 })),
      found(5, 5, "zero"),
    ]);
    expect(kept).toHaveLength(1);
    expect(kept[0]?.action.kind).toBe(PiiAction.mask({ keepLast: 4 }).kind);
  });

  it("orders by start/rank, keeps distinct findings sharing an end, upgrades overlapped trailing/nested MaskPart, and breaks ties by rank then start", () => {
    // withSafeParts sorts by start (not start+start) and keeps distinct findings with same end
    const ordered = withSafeParts([found(10, 12, "c"), found(2, 10, "b"), found(0, 10, "a")]);
    expect(spans(ordered)).toEqual(["a:0-10", "b:2-10", "c:10-12"]);
    // positive equal starts fall through to rank tie-breaker (start + start would be > 0 and skip rank)
    const rankedSameStart = withSafeParts([
      found(5, 10, "second", PiiAction.mask(), 2),
      found(5, 12, "first", PiiAction.mask(), 1),
    ]);
    expect(spans(rankedSameStart)).toEqual(["first:5-12", "second:5-10"]);
    // trailing MaskPart overlapped only by earlier finding upgrades to Mask
    const trailing = withSafeParts([
      found(0, 10, "a"),
      found(5, 8, "b", PiiAction.mask({ keepLast: 2 })),
    ]);
    expect(trailing[1]?.action).toEqual(PiiAction.mask());
    // end tracks max, not min, so a later finding inside the first is still overlapped
    const nested = withSafeParts([
      found(0, 20, "a"),
      found(2, 5, "b"),
      found(10, 15, "c", PiiAction.mask({ keepLast: 2 })),
    ]);
    expect(nested[2]?.action).toEqual(PiiAction.mask());
    // same length: lower rank wins; same length and rank: earlier start wins
    expect(
      withoutOverlaps([
        found(0, 10, "early", PiiAction.mask(), 1),
        found(0, 10, "late", PiiAction.tokenize(), 2),
      ])[0]?.label,
    ).toBe("early");
    expect(
      withoutOverlaps([
        found(0, 10, "first", PiiAction.mask(), 0),
        found(0, 10, "second", PiiAction.tokenize(), 0),
      ])[0]?.label,
    ).toBe("first");
    expect(
      spans(
        withoutOverlaps([
          found(0, 10, "late", PiiAction.mask(), 2),
          found(5, 15, "early", PiiAction.mask(), 1),
        ]),
      ),
    ).toEqual(["late:0-5", "early:5-15"]);
    expect(
      spans(
        withoutOverlaps([
          found(5, 15, "second", PiiAction.mask(), 0),
          found(0, 10, "first", PiiAction.mask(), 0),
        ]),
      ),
    ).toEqual(["first:0-10", "second:10-15"]);
    // adjacent touching ranges do not overlap
    expect(spans(withoutOverlaps([found(0, 5, "a"), found(5, 10, "b")]))).toEqual([
      "a:0-5",
      "b:5-10",
    ]);
  });

  it("every character any detector found is covered, once", () => {
    const range = fc
      .tuple(fc.nat(30), fc.integer({ min: 1, max: 12 }), fc.nat(3))
      .map(([start, length, rank]) => found(start, start + length, "x", PiiAction.mask(), rank));
    fc.assert(
      fc.property(fc.array(range, { maxLength: 8 }), (findings) => {
        const kept = withoutOverlaps(findings);
        for (let at = 0; at < 45; at += 1) {
          const holds = ({ start, end }: PiiFinding): boolean => start <= at && at < end;
          expect(kept.filter(holds)).toHaveLength(findings.some(holds) ? 1 : 0);
        }
        expect(kept.map(({ start }) => start)).toEqual(
          kept.map(({ start }) => start).sort((first, second) => first - second),
        );
      }),
    );
  });
});
