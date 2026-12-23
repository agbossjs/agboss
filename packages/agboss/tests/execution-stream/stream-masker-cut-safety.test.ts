/**
 * Review 0.1.4 (PR 1774): a cut of the text a project's detector masks is made only where the two halves masked apart read
 * as the whole masked at once — a value that has whitespace or a sentence end inside it (a card in groups, "Dr. Alice Smith")
 * is never shown in two unmasked halves, at the cap or after a sentence end; and when no cut can be proven the text is
 * `MASK_FAILED`, never raw.
 */
import { describe, expect, it } from "vitest";
import {
  PiiAction,
  PiiKind,
  PiiPolicy,
  type PiiMatch,
  type PiiPolicyHandler,
} from "../../src/index.js";
import { MASK_FAILED } from "../../src/pii/detector-timeout.js";
import { observabilityMaskOf } from "../../src/pii/observability-mask.js";
import { piiPolicyMetaOf } from "../../src/pii/policy-checks.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { runtimePolicyOf } from "../../src/pii/runtime-policy.js";
import { WINDOW_CAP } from "../../src/run/stream/stream-mask-window.js";
import {
  SEGMENT_CAP,
  StreamObservabilityMasker,
} from "../../src/run/stream/stream-observability-masker.js";
import { VirtualClock } from "../../src/testing/clock.js";

const NAME = "Dr. Alice Smith";
const CARD = "4111 1111 1111 1111";
const EMAIL = "alice@example.com";

@PiiPolicy({
  name: "cut-formats-pii-policy",
  rules: [PiiKind.Email.mask(), PiiKind.CardNumber.mask()],
})
class Formats {}

/** A project's detector: a value with a sentence end inside it. */
@PiiPolicy({ name: "cut-name-pii-policy", action: PiiAction.mask(), maxMatchLength: 15 })
class Names implements PiiPolicyHandler {
  findMatches(text: string): readonly PiiMatch[] {
    const found: PiiMatch[] = [];
    for (let at = text.indexOf(NAME); at >= 0; at = text.indexOf(NAME, at + 1))
      found.push({ start: at, end: at + NAME.length });
    return found;
  }
}

const clock = new VirtualClock();
const policyOf = (cls: new () => object) => {
  const meta = piiPolicyMetaOf(cls);
  if (meta === undefined) throw new Error("not a policy");
  return runtimePolicyOf({ meta, instance: new cls(), key: "k", clock });
};
const mask = observabilityMaskOf(
  new PiiPolicySet([policyOf(Formats), policyOf(Names)], "field-key"),
  undefined,
  clock,
);

async function said(text: string, size: number): Promise<string> {
  const out: string[] = [];
  const masker = new StreamObservabilityMasker(mask, (delta) => out.push(delta), false);
  for (let at = 0; at < text.length; at += size) masker.push(text.slice(at, at + size));
  await masker.end();
  return out.join("");
}

/** `filler` of words with no sentence end, so that `value` ends or straddles offset `at`. */
const placed = (value: string, at: number, after = ""): string => {
  const before = "word ".repeat(Math.ceil(at / 5)).slice(0, at - Math.floor(value.length / 2) - 1);
  return `${before.trimEnd()} ${value}${after}`;
};

describe("a cut never lies across a value", () => {
  it("a card in groups straddling the cap is masked", async () => {
    const text = placed(CARD, SEGMENT_CAP, " end");

    const shown = await said(text, 7);

    expect(shown).not.toContain("4111");
    expect(shown).not.toContain("1111");
  });

  it("a name with a sentence end inside it, straddling the cap and straddling a late sentence end, is masked", async () => {
    for (const at of [SEGMENT_CAP, SEGMENT_CAP + 500, 1000]) {
      const shown = await said(`${placed(NAME, at, " is here. And more words follow")}`, 9);

      expect(shown).not.toContain("Alice");
      expect(shown).not.toContain("Smith");
    }
  });

  it("an email straddling the cap is masked", async () => {
    const shown = await said(placed(EMAIL, SEGMENT_CAP, " and more words"), 5);

    expect(shown).not.toContain("alice");
    expect(shown).not.toContain("example.com");
  });

  it("what is not a value is shown as it was said", async () => {
    const text = `${"plain words here. ".repeat(500)}done`;

    expect(await said(text, 11)).toBe(text);
  });
});

describe("a match longer than the lookahead", () => {
  it("is proven against the whole buffered text: a cut inside a 300-character match is never made", async () => {
    const value = "abc ".repeat(75);
    @PiiPolicy({ name: "cut-long-pii-policy", action: PiiAction.mask(), maxMatchLength: 300 })
    class Long implements PiiPolicyHandler {
      findMatches(text: string): readonly PiiMatch[] {
        const at = text.indexOf(value);
        return at < 0 ? [] : [{ start: at, end: at + value.length }];
      }
    }
    const long = observabilityMaskOf(
      new PiiPolicySet([policyOf(Long)], "field-key"),
      undefined,
      clock,
    );
    const out: string[] = [];
    const masker = new StreamObservabilityMasker(long, (delta) => out.push(delta), false);

    masker.push(`${"fill ".repeat(760)}${value}${"tail ".repeat(20)}`);
    await masker.end();

    expect(out.join("")).not.toContain("abc abc");
  });
});

describe("a failure is sticky for the attempt", () => {
  it("after a cut that cannot be proven, everything said later is MASK_FAILED, never raw", async () => {
    // the mask's answer on a whole differs from its answers on the parts at every place: nothing can be proven
    const unstable = {
      text: (text: string) => text,
      value: (text: string) => Promise.resolve(`${text}#`),
      isSyncOnly: false,
    };
    const out: string[] = [];
    const masker = new StreamObservabilityMasker(
      unstable as never,
      (delta) => out.push(delta),
      false,
    );

    masker.push("word ".repeat(Math.ceil(WINDOW_CAP / 5) + 40));
    await masker.end();
    const failed = out.length;
    expect(out).toEqual([MASK_FAILED]);

    masker.push("AFTERFAIL value that straddles ");
    masker.push("the dropped prefix");
    await masker.end();

    expect(out.slice(failed).every((delta) => delta === MASK_FAILED)).toBe(true);
    expect(out.length).toBeGreaterThan(failed);
    expect(out.join("")).not.toContain("AFTERFAIL");
  });
});

describe("no cut can be proven: fail closed", () => {
  it("a text past the window's cap with a value at every place is MASK_FAILED, never raw", async () => {
    // a detector whose answer changes with the cut at every place: nothing can be proven
    const unstable = {
      text: (text: string) => text,
      value: (text: string) => Promise.resolve(`[${String(text.length % 7)}]`),
      isSyncOnly: false,
    };
    const out: string[] = [];
    const masker = new StreamObservabilityMasker(
      unstable as never,
      (delta) => out.push(delta),
      false,
    );

    masker.push(`${"secret ".repeat(Math.ceil(WINDOW_CAP / 7) + 20)}`);
    await masker.end();

    expect(out.length).toBeGreaterThan(0);
    expect(out.join("")).not.toContain("secret");
    expect(out).toContain(MASK_FAILED);
  });
});
