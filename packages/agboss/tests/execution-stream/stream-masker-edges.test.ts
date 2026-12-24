/** #1613 AC2: the edges of the masker and of its window: what a held, a retracted, an empty-mask and a late attempt writes. */
import { describe, expect, it } from "vitest";
import { PiiAction, PiiKind, PiiPolicy } from "../../src/index.js";
import { MASK_FAILED } from "../../src/pii/detector-timeout.js";
import {
  NO_OBSERVABILITY_MASK,
  observabilityMaskOf,
  type ObservabilityMask,
} from "../../src/pii/observability-mask.js";
import { piiPolicyMetaOf } from "../../src/pii/policy-checks.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { runtimePolicyOf } from "../../src/pii/runtime-policy.js";
import {
  SEGMENT_CAP,
  StreamObservabilityMasker,
} from "../../src/run/stream/stream-observability-masker.js";
import { LOOKAHEAD, settledOf, WINDOW_CAP } from "../../src/run/stream/stream-mask-window.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { asFixture } from "../helpers/as-fixture.js";

@PiiPolicy({ name: "edge-card-pii-policy", rules: [PiiKind.CardNumber.mask()] })
class CardPolicy {}

const meta = piiPolicyMetaOf(CardPolicy);
if (meta === undefined) throw new Error("not a policy");
const cards = observabilityMaskOf(
  new PiiPolicySet(
    [runtimePolicyOf({ meta, instance: new CardPolicy(), key: "k", clock: new VirtualClock() })],
    "field-key",
  ),
);
const CARD = "4111 1111 1111 1111";

/** A mask by its answers: `isSyncOnly`, `isEmpty`, what it says of a text, and — when it can fail — `valueOrThrow`. */
const maskOf = (parts: Partial<ObservabilityMask>): ObservabilityMask =>
  asFixture<ObservabilityMask>({
    text: (text: string) => text.toUpperCase(),
    value: (text: string) => Promise.resolve(`V(${text})`),
    ...parts,
  });

/** A project's detector that can be told by its upper case: it masks a text the same whole or in parts. */
const upperOf = (): ObservabilityMask =>
  maskOf({
    isSyncOnly: false,
    maxMatchLength: 1,
    value: (text: string) => Promise.resolve(text.toUpperCase()),
  });

const settle = async (): Promise<void> => {
  for (let at = 0; at < 20; at += 1) await new Promise<void>((resolve) => setImmediate(resolve));
};

function masker(mask: ObservabilityMask, isHeld = false) {
  const out: string[] = [];
  return { out, masker: new StreamObservabilityMasker(mask, (delta) => out.push(delta), isHeld) };
}

describe("the masker's guards (#1613 AC2)", () => {
  it("a mask that says it masks nothing passes each token as it comes, an empty token no frame at all", () => {
    const { out, masker: one } = masker(maskOf({ isEmpty: true, isSyncOnly: true }));

    one.push("he");
    one.push("");
    one.push("llo");

    expect(out).toEqual(["he", "llo"]);
  });

  it("a held attempt writes nothing however much it is said, nothing at its end, only the answer at its release — and a release of an attempt that is not held writes nothing", async () => {
    const held = masker(cards, true);
    const open = masker(cards, false);

    for (let at = 0; at < 60; at += 1) held.masker.push("word word ");
    await held.masker.end();
    expect(held.out).toEqual([]);
    await held.masker.release("the answer");
    await open.masker.release("not held");

    expect(held.out).toEqual(["the answer"]);
    expect(open.out).toEqual([]);
  });

  it("a retracted attempt writes nothing more: not what is said after it, not what it ends with", async () => {
    const { out, masker: one } = masker(maskOf({ isSyncOnly: true }));

    one.push("a long enough text, said before the retraction, to settle part of it ".repeat(4));
    const before = out.length;
    one.discard();
    one.push("and what is said after ".repeat(10));
    await one.end();

    expect(out).toHaveLength(before);
  });

  it("a mask that answers at once is asked for its text, never its value; one that may be slow, for its value, never its text", async () => {
    const fast = masker(maskOf({ isSyncOnly: true }));
    const slow = masker(maskOf({ isSyncOnly: false }));

    fast.masker.push("ab cd");
    await fast.masker.end();
    slow.masker.push("ab cd");
    await slow.masker.end();

    expect(fast.out).toEqual(["AB CD"]);
    expect(slow.out).toEqual(["V(ab cd)"]);
  });

  it("a mask that can fail is asked for the value that throws; one that cannot, for its value", async () => {
    const throws = masker(maskOf({ isSyncOnly: false, valueOrThrow: () => Promise.resolve("T") }));
    const failing = masker(
      maskOf({ isSyncOnly: false, valueOrThrow: () => Promise.reject(new Error("x")) }),
    );

    throws.masker.push("One. ");
    failing.masker.push("One. ");
    await throws.masker.end();
    await failing.masker.end();

    expect(throws.out).toEqual(["T"]);
    expect(failing.out).toEqual([MASK_FAILED]);
  });

  it("a project's detector is asked up to a proven sentence end, the newest LOOKAHEAD characters wait, and the rest goes at the end of the attempt", async () => {
    const { out, masker: one } = masker(upperOf());
    const pad = "x".repeat(LOOKAHEAD);

    one.push(`First. ${pad}`);
    await settle();
    expect(out).toEqual(["FIRST. "]);
    one.push(`Second. ${pad}`);
    await settle();
    expect(out).toEqual(["FIRST. ", `${pad.toUpperCase()}SECOND. `]);
    await one.end();

    expect(out.join("")).toBe(`First. ${pad}Second. ${pad}`.toUpperCase());
  });

  it("a text shorter than the lookahead is masked whole, at the end of the attempt", async () => {
    const { out, masker: one } = masker(upperOf());

    one.push("First. Sec");
    await settle();
    expect(out).toEqual([]);
    await one.end();

    expect(out).toEqual(["FIRST. SEC"]);
  });

  it("a retraction while the detector is asked drops what it answers", async () => {
    const { out, masker: one } = masker(maskOf({ isSyncOnly: false }));

    one.push("A sentence. ");
    one.discard();
    await settle();

    expect(out).toEqual([]);
  });

  it("text that never ends a sentence is cut at a whitespace once it is long, the newest lookahead waits; short, it waits whole; a sentence end near the end waits too", async () => {
    const long = masker(upperOf());
    const short = masker(upperOf());
    const ended = masker(upperOf());
    const words = "word ".repeat(1000);

    long.masker.push(`${words}tail`);
    short.masker.push("word ".repeat(100));
    ended.masker.push(`${words.slice(0, 4200)}. And more`);
    await settle();

    expect(long.out).toHaveLength(1);
    expect(long.out[0]?.startsWith("WORD WORD ")).toBe(true);
    expect(long.out[0]?.length).toBeLessThanOrEqual(`${words}tail`.length - LOOKAHEAD);
    await long.masker.end();
    expect(long.out.join("")).toBe(`${words}tail`.toUpperCase());
    expect(short.out).toEqual([]);
    expect(ended.out).toHaveLength(1);
    expect(ended.out[0]).toContain("WORD");
    await ended.masker.end();
    expect(ended.out.join("")).toBe(`${words.slice(0, 4200)}. And more`.toUpperCase());
  });
});

describe("the cap of what waits for a sentence's end (#1613 AC2)", () => {
  it("a text of exactly the cap is cut at its last whitespace; one a character short of it waits", async () => {
    const atCap = masker(upperOf());
    const short = masker(upperOf());

    atCap.masker.push("a ".repeat(SEGMENT_CAP / 2));
    short.masker.push("a ".repeat(SEGMENT_CAP / 2).slice(0, -1));
    await settle();

    expect(atCap.out).toHaveLength(1);
    expect(short.out).toEqual([]);
  });
});

describe("the window of the text mask (#1613 AC2)", () => {
  it("a whitespace at the very start is a cut: one character settles when the window just allows it", () => {
    const text = ` ${"x".repeat(LOOKAHEAD)}`;

    expect(settledOf(text, (found) => found, false)).toEqual({
      masked: " ",
      rest: "x".repeat(LOOKAHEAD),
    });
  });

  it("asks the mask a few times, not once per whitespace, of a value with hundreds of them", () => {
    const value = `password${" ".repeat(900)}:${" ".repeat(900)}hunter2`;
    const text = `said first ${value} ${"then ".repeat(30)}`;
    let asked = 0;
    const mask = (part: string): string => {
      asked += 1;
      return part.includes(value) ? part.replace(value, "[password]") : part;
    };

    // the newest places that may be cut lie inside the value
    const open = settledOf(text.slice(0, text.indexOf("hunter2") + "hunter2".length), mask, false);
    expect(asked).toBeLessThan(40);
    expect(open.masked + mask(open.rest)).toContain("said first [password]");
    expect(open.masked).not.toContain("password ");
  });

  it("a text that is done is all settled and nothing waits", () => {
    expect(settledOf("hello world", (text) => text, true)).toEqual({
      masked: "hello world",
      rest: "",
    });
  });

  it("the settled part ends after a whitespace and leaves at least the lookahead, whatever the length", () => {
    for (let length = LOOKAHEAD + 10; length < LOOKAHEAD + 60; length += 1) {
      const text = "ab ".repeat(100).slice(0, length);

      const { masked, rest } = settledOf(text, (found) => found, false);

      expect(masked.length).toBeGreaterThan(0);
      expect(masked).toMatch(/\s$/u);
      expect(rest.length).toBeGreaterThanOrEqual(LOOKAHEAD);
      expect(masked + rest).toBe(text);
    }
  });

  it("a value that has whitespace in it is never cut in two: the cut goes before it", () => {
    const prefix = "hello world ";
    const text = `${prefix}${CARD} ${"y".repeat(LOOKAHEAD - 15)}`;
    // the first candidate cut is right after the card's first group
    expect(prefix.length + 5 + LOOKAHEAD).toBe(text.length);

    const { masked, rest } = settledOf(text, (found) => cards.text(found), false);

    expect(masked).toBe(prefix);
    expect(rest).toBe(text.slice(prefix.length));
    expect(masked + cards.text(rest)).toBe(cards.text(text));
  });

  it("with no whitespace a text waits until it outgrows the window's cap; past it a safe cut is made anywhere", () => {
    const secret = "acct-9981-XYZ";
    const mask = (found: string) => found.replaceAll(secret, "<account>");
    const atCap = "x".repeat(WINDOW_CAP);
    const pastCap = `${"x".repeat(WINDOW_CAP - 100)}${secret}${"y".repeat(400)}`;

    expect(settledOf(atCap, mask, false)).toEqual({ masked: "", rest: atCap });
    const forced = settledOf(`${atCap}x`, mask, false);
    const crossing = settledOf(pastCap, mask, false);

    expect(forced.masked.length).toBeGreaterThan(0);
    expect(crossing.masked.length).toBeGreaterThan(0);
    expect(crossing.masked + crossing.rest).not.toContain("acct-9981");
    expect(crossing.masked + mask(crossing.rest)).toBe(mask(pastCap));
  });
});
