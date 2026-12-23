/** Review 0.1.4: of two values that overlap the longer is masked whole, and what it leaves of the other is masked too. */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { PiiAction, type AnyPiiAction } from "../../src/pii/actions.js";
import { maskedText, type PiiFinding } from "../../src/pii/masking.js";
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

  it("a finding of no length is none", () => {
    expect(withoutOverlaps([found(3, 3, "none")])).toEqual([]);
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
