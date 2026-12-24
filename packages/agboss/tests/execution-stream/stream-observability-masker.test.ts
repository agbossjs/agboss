/** #1613 AC2(a): what the execution stream keeps of a model's text, said in tokens of 2 characters, is masked, whatever the split. */
import { describe, expect, it } from "vitest";
import {
  PiiAction,
  PiiKind,
  PiiPolicy,
  type PiiMatch,
  type PiiPolicyHandler,
} from "../../src/index.js";
import { MASK_FAILED } from "../../src/pii/detector-timeout.js";
import { NO_OBSERVABILITY_MASK, observabilityMaskOf } from "../../src/pii/observability-mask.js";
import { piiPolicyMetaOf } from "../../src/pii/policy-checks.js";
import { PiiPolicySet, type SensitiveValue } from "../../src/pii/policy-set.js";
import { runtimePolicyOf } from "../../src/pii/runtime-policy.js";
import { StreamObservabilityMasker } from "../../src/run/stream/stream-observability-masker.js";
import { LOOKAHEAD, settledOf } from "../../src/run/stream/stream-mask-window.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { seconds } from "../../src/units/index.js";

const EMAIL = "alice@example.com";
const CARD = "4111-1111-1111-1111";
const SAID = `Contact ${EMAIL} or ${CARD} today. Then call the desk, and say hello to everyone at the front of the building. `;

@PiiPolicy({
  name: "contact-pii-policy",
  rules: [PiiKind.Email.mask(), PiiKind.CardNumber.mask()],
})
class ContactPolicy {}

@PiiPolicy({ name: "shouting-pii-policy", action: PiiAction.mask(), maxMatchLength: 6 })
class ShoutingPolicy implements PiiPolicyHandler {
  findMatches(text: string): readonly PiiMatch[] {
    return [...text.matchAll(/SECRET/gu)].map((found) => ({
      start: found.index,
      end: found.index + 6,
    }));
  }
}

const clock = new VirtualClock();
const policyOf = (cls: new () => object) => {
  const meta = piiPolicyMetaOf(cls);
  if (meta === undefined) throw new Error("not a policy");
  return runtimePolicyOf({ meta, instance: new cls(), key: "k", clock });
};
const formats = () => observabilityMaskOf(new PiiPolicySet([policyOf(ContactPolicy)], "field-key"));

/** The text said in pieces of `size` characters, and what the masker gave. */
async function said(
  mask: ReturnType<typeof observabilityMaskOf>,
  text: string,
  size: number,
  isHeld = false,
) {
  const out: string[] = [];
  const masker = new StreamObservabilityMasker(mask, (delta) => out.push(delta), isHeld);
  for (let at = 0; at < text.length; at += size) masker.push(text.slice(at, at + size));
  await masker.end();
  return { out, masker };
}

describe("StreamObservabilityMasker (#1613 AC2)", () => {
  it("AC2: with no policy the tokens go on as they come, none held back", async () => {
    const { out } = await said(NO_OBSERVABILITY_MASK, "hello world", 2);

    expect(out).toEqual(["he", "ll", "o ", "wo", "rl", "d"]);
  });

  it.each([1, 2, 3, 4, 7])(
    "AC2: an email and a card said in tokens of %i characters are masked, and the pieces joined are the whole masked",
    async (size) => {
      const mask = formats();
      const { out } = await said(mask, SAID, size);

      const joined = out.join("");
      expect(joined).toBe(mask.text(SAID));
      expect(joined).not.toContain("alice");
      expect(joined).not.toContain("example.com");
      expect(joined).not.toContain("4111");
      expect(joined).not.toContain("1111");
      for (const piece of out) expect(piece).not.toMatch(/alice|example|4111|1111/u);
    },
  );

  it("AC2: a value split across tokens is never shown in part, at any moment of the stream", async () => {
    const mask = formats();
    const out: string[] = [];
    const masker = new StreamObservabilityMasker(mask, (delta) => out.push(delta), false);

    for (const token of ["Mail al", "ice@exa", "mple.", "com now"]) masker.push(token);

    expect(out.join("")).not.toMatch(/alice|exa|mple/u);
    await masker.end();
    expect(out.join("")).toBe(mask.text("Mail alice@example.com now"));
  });

  it("AC2: a sensitive context value split across tokens is masked the same way", async () => {
    const value: SensitiveValue = {
      value: "acct-9981-XYZ",
      label: "account",
      action: PiiAction.mask(),
    };
    const mask = observabilityMaskOf(new PiiPolicySet([], "field-key", [value]));

    const { out } = await said(
      mask,
      "the account acct-9981-XYZ was closed on Monday after the call",
      3,
    );

    expect(out.join("")).not.toContain("9981");
    expect(out.join("")).toBe(
      mask.text("the account acct-9981-XYZ was closed on Monday after the call"),
    );
  });

  it("AC2: text without anything to mask settles as it comes, all but the lookahead window", async () => {
    const mask = formats();
    const out: string[] = [];
    const masker = new StreamObservabilityMasker(mask, (delta) => out.push(delta), false);

    masker.push("word ".repeat(100));

    expect(out.join("").length).toBeGreaterThan(0);
    expect(out.join("").length).toBeLessThanOrEqual(500 - LOOKAHEAD);
    await masker.end();
    expect(out.join("")).toBe("word ".repeat(100));
  });

  it("AC2: a long text with no whitespace is cut where no value lies across the cut, never inside a value", () => {
    // a sensitive value is found by a linear scan: the policies' regexes are quadratic on 16 KiB of one word
    const secret: SensitiveValue = {
      value: "acct-9981-XYZ",
      label: "account",
      action: PiiAction.mask(),
    };
    const mask = observabilityMaskOf(new PiiPolicySet([], "field-key", [secret]));
    const text = `${"x".repeat(16_000)}acct-9981-XYZ${"y".repeat(600)}`;

    const { masked, rest } = settledOf(text, (part) => mask.text(part), false);

    expect(masked.length).toBeGreaterThan(0);
    expect(masked + mask.text(rest)).toBe(mask.text(text));
    expect(masked + rest).not.toContain("acct-9981");
  });

  it("AC2: a project's detector masks a sentence at a time, in order, and its tokens never wait out of order", async () => {
    const mask = observabilityMaskOf(
      new PiiPolicySet([policyOf(ShoutingPolicy)], "field-key"),
      undefined,
      clock,
    );

    const { out } = await said(mask, "One SECRET here. Two is plain. Three SECRET too", 5);

    expect(out.join("")).not.toContain("SECRET");
    expect(out[0]).toContain("One");
    expect(out.join("")).toContain("Two is plain.");
  });

  it("AC2: a segment the project's detector failed on is MASK_FAILED, and so is the text that waited with it (a cut cannot be proven)", async () => {
    const failing: PiiPolicyHandler = {
      findMatches: (text: string) => {
        if (text.includes("boom")) throw new Error("detector broke");
        return [];
      },
    };
    const meta = { name: "failing-pii-policy", action: PiiAction.mask(), deps: [] };
    const set = new PiiPolicySet(
      [runtimePolicyOf({ meta, instance: failing, key: "k", clock })],
      "field-key",
    );

    const { out } = await said(
      observabilityMaskOf(set, undefined, clock),
      "A boom raw. All fine now. ",
      4,
    );

    expect(out).toEqual([MASK_FAILED]);
  });

  it("AC2: a held attempt writes nothing until release, then the answer as the checks read it, masked once", async () => {
    const mask = formats();
    const { out, masker } = await said(mask, `my email is ${EMAIL}`, 2, true);

    expect(out).toEqual([]);
    await masker.release(`my email is ${EMAIL}`);

    expect(out).toEqual(["my email is " + mask.text(EMAIL)]);
    expect(out.join("")).not.toContain("alice");
  });

  it("AC2: a held attempt that is retracted never writes a byte", async () => {
    const { out, masker } = await said(formats(), `held ${EMAIL}`, 2, true);

    masker.discard();
    await masker.release("anything");

    expect(out).toEqual([]);
  });

  it("AC2: a retracted attempt drops what waited in the window and what the detector was still asked", async () => {
    const mask = formats();
    const out: string[] = [];
    const masker = new StreamObservabilityMasker(mask, (delta) => out.push(delta), false);
    masker.push("short text that waits");

    masker.discard();
    masker.push("more");
    await masker.end();

    expect(out).toEqual([]);
  });

  it("AC2: the deadline of a stuck detector is the walk's: the segment is MASK_FAILED once it passes", async () => {
    const stuck: PiiPolicyHandler = {
      findMatches: () => new Promise<readonly PiiMatch[]>(() => undefined),
    };
    const meta = { name: "stuck-pii-policy", action: PiiAction.mask(), deps: [] };
    const virtual = new VirtualClock();
    const set = new PiiPolicySet(
      [runtimePolicyOf({ meta, instance: stuck, key: "k", clock: virtual })],
      "field-key",
    );
    const out: string[] = [];
    const masker = new StreamObservabilityMasker(
      observabilityMaskOf(set, undefined, virtual),
      (d) => out.push(d),
      false,
    );
    masker.push("It never answers. ");
    const ended = masker.end();
    // the detector is asked, and the walk's deadline armed, a few turns later
    for (let at = 0; at < 30; at += 1) await new Promise<void>((resolve) => setImmediate(resolve));

    await virtual.advance(seconds(5));
    await ended;

    expect(out).toEqual([MASK_FAILED]);
  });
});
