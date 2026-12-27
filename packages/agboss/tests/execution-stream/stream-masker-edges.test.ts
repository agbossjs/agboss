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
import {
  BACKLOG_CAP,
  LOOKAHEAD,
  placesUpTo,
  settledOf,
  WINDOW_CAP,
} from "../../src/run/stream/stream-mask-window.js";
import {
  cutCandidates,
  CUT_PLACES,
  NoCut,
  provenCutOf,
} from "../../src/run/stream/stream-segment-cut.js";
import { afterShown, ShownContext } from "../../src/run/stream/stream-shown-context.js";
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

  it("placesUpTo avoids splitting surrogate pairs, respects limit, and includes position 1", () => {
    const emoji = "a\uD83D\uDE00b"; // indices: 0:'a', 1:high, 2:low, 3:'b'
    expect([...placesUpTo(emoji, 2)]).toEqual([1, 1]);
    expect([...placesUpTo("ab", 1)]).toEqual([1]);
    expect([...placesUpTo("\uD83D\uDE00", 1)]).toEqual([]);
    expect([...placesUpTo("a\uDE00b", 1)]).toEqual([1]); // lone low surrogate not preceded by high
    expect([...placesUpTo("abcdef", 5)]).toEqual([5, 4, 3, 1]);
    expect([...placesUpTo("a\uD83D\uDE00b".repeat(10), 20)].every((at) => at <= 20)).toBe(true);
  });

  it("spacesUpTo steps back strictly before the last failed space", () => {
    const text = `ok ${"a".repeat(20)} ${"x".repeat(LOOKAHEAD)}`;
    const seen: number[] = [];
    const mask = (s: string) => {
      seen.push(s.length);
      return s.includes(`${"a".repeat(20)} ${"x".repeat(5)}`)
        ? s.replace(`${"a".repeat(20)} ${"x".repeat(5)}`, "[X]")
        : s;
    };
    const res = settledOf(text, mask, false);
    expect(res.masked).toBe("ok ");
    expect(res.rest.startsWith("a".repeat(20))).toBe(true);
  });
});

describe("cutCandidates and provenCutOf (#1613 AC2)", () => {
  const noOpen = { isLong: false, holdback: 2, openAt: 100_000 };

  it("recognizes wide sentence ends, newlines, position 1, and caps at CUT_PLACES", () => {
    expect(cutCandidates("一二三。四五六", { isLong: false, holdback: 1, openAt: 100 })).toEqual([
      4,
    ]);
    expect(cutCandidates("a\nbcd", noOpen)).toEqual([2]);
    expect(cutCandidates("\nabc", noOpen)).toEqual([1]);
    const many = "a. ".repeat(20) + "xx";
    expect(cutCandidates(many, noOpen)).toHaveLength(CUT_PLACES);
  });

  it("falls back to capped placesUpTo when isLong and no punctuation/space exists", () => {
    const plain = "x".repeat(WINDOW_CAP + 10);
    const cuts = cutCandidates(plain, { isLong: true, holdback: 2, openAt: WINDOW_CAP + 10 });
    expect(cuts).toHaveLength(CUT_PLACES);
    expect(cuts[0]).toBe(WINDOW_CAP + 8);
  });

  it("provenCutOf rejects unproven whole, missing candidate, contradicting prefix, and mismatched split", async () => {
    const shown = { raw: "PRE:", masked: "PRE:" };
    const limits = { isLong: false, holdback: 1, openAt: 100 };

    // whole contradicts shown
    expect(await provenCutOf("a. b", () => Promise.resolve("BAD:a. b"), limits, shown)).toBe(
      NoCut.Unproven,
    );
    // single candidate that contradicts shown on prefix only
    expect(
      await provenCutOf("a. b", (s) => Promise.resolve(s === "PRE:a. " ? "BAD" : s), limits, shown),
    ).toBe(NoCut.Unproven);
    // split differs from whole
    expect(
      await provenCutOf(
        "a. b",
        (s) => Promise.resolve(s === "PRE:a. b" ? "WHOLE" : s),
        limits,
        shown,
      ),
    ).toBe(NoCut.Unproven);
  });
});

describe("ShownContext (#1613 AC2)", () => {
  it("evicts oldest whole segments only when remaining length stays >= size, and clear resets it", () => {
    const ctx = new ShownContext(5);
    ctx.add({ raw: "aa", masked: "AA" });
    ctx.add({ raw: "bbb", masked: "BBB" });
    expect(ctx.text).toEqual({ raw: "aabbb", masked: "AABBB" });
    ctx.add({ raw: "cc", masked: "CC" }); // total 7, dropping "aa" leaves 5 >= 5 -> drops "aa"
    expect(ctx.text).toEqual({ raw: "bbbcc", masked: "BBBCC" });
    ctx.add({ raw: "d", masked: "D" }); // total 6, dropping "bbb" leaves 3 < 5 -> keeps "bbb"
    expect(ctx.text).toEqual({ raw: "bbbccd", masked: "BBBCCD" });
    ctx.clear();
    expect(ctx.text).toEqual({ raw: "", masked: "" });
    expect(afterShown("nope", { raw: "x", masked: "X" })).toBeUndefined();
  });
});

describe("StreamObservabilityMasker failure, pacing, and backlog guards (#1613 AC2)", () => {
  it("sync mask streams past WINDOW_CAP, fails strictly above WINDOW_CAP without cut, and emits MASK_FAILED once per post-fail text", async () => {
    const sync = masker(maskOf({ isSyncOnly: true, text: (t) => (t === "" ? "" : "[ALL]") }));
    sync.masker.push("x".repeat(WINDOW_CAP));
    expect(sync.out).toEqual([]);
    sync.masker.push("x");
    expect(sync.out).toEqual([MASK_FAILED]);
    sync.masker.push("more");
    sync.masker.push("x".repeat(WINDOW_CAP + 10));
    expect(sync.out).toEqual([MASK_FAILED]);
    await sync.masker.end();
    expect(sync.out).toEqual([MASK_FAILED, MASK_FAILED]);
    await sync.masker.end();
    expect(sync.out).toEqual([MASK_FAILED, MASK_FAILED]);
  });

  it("async mask without maxMatchLength is unbounded: waits at WINDOW_CAP and fails at WINDOW_CAP + 1", async () => {
    const atCap = masker(maskOf({ isSyncOnly: false, value: (t) => Promise.resolve(t) }));
    atCap.masker.push("a".repeat(WINDOW_CAP));
    await settle();
    expect(atCap.out).toEqual([]);
    await atCap.masker.end();
    expect(atCap.out).toEqual(["a".repeat(WINDOW_CAP)]);

    const overCap = masker(maskOf({ isSyncOnly: false, value: (t) => Promise.resolve(t) }));
    overCap.masker.push("a".repeat(WINDOW_CAP + 1));
    await settle();
    expect(overCap.out).toEqual([MASK_FAILED]);
    overCap.masker.push("tail");
    await overCap.masker.end();
    expect(overCap.out).toEqual([MASK_FAILED, MASK_FAILED]);
  });

  it("async bounded mask respects maxMatchLength holdback, caps shown context, paces unproven cuts, and fails at WINDOW_CAP without cut", async () => {
    const bigHold = masker(
      maskOf({ isSyncOnly: false, maxMatchLength: 200, value: (t) => Promise.resolve(t) }),
    );
    bigHold.masker.push(`One. ${"x".repeat(199)}`);
    await settle();
    expect(bigHold.out).toEqual([]);
    bigHold.masker.push("x".repeat(200));
    await settle();
    expect(bigHold.out).toEqual(["One. "]);
    await bigHold.masker.end();

    // unproven cut doubles pace up to SEGMENT_CAP; asking with a mask that differs on split triggers NoCut.Unproven
    let calls = 0;
    const unproven = masker(
      maskOf({
        isSyncOnly: false,
        maxMatchLength: 100,
        value: (t: string) => {
          calls += 1;
          return Promise.resolve(`W(${String(t.length)}):${t}`);
        },
      }),
    );
    unproven.masker.push(`One. ${"x".repeat(LOOKAHEAD)}`);
    await settle();
    const afterFirst = calls;
    expect(afterFirst).toBeGreaterThan(0);
    expect(unproven.out).toEqual([]);
    // push less than doubled pace (2 * 128 = 256): should NOT schedule another look yet
    unproven.masker.push("y".repeat(200));
    await settle();
    expect(calls).toBe(afterFirst);
    // reach doubled pace: schedules again
    unproven.masker.push("y".repeat(60));
    await settle();
    expect(calls).toBeGreaterThan(afterFirst);

    // hitting WINDOW_CAP with no cut fails closed
    const full = masker(
      maskOf({
        isSyncOnly: false,
        maxMatchLength: 100,
        value: (t: string) => Promise.resolve(`W(${String(t.length)}):${t}`),
      }),
    );
    full.masker.push("z".repeat(WINDOW_CAP));
    await settle();
    expect(full.out).toEqual([MASK_FAILED]);
  });

  it("async bounded mask fails closed when backlog exceeds BACKLOG_CAP, when finish contradicts shown, and when release rejects", async () => {
    const overBacklog = masker(
      maskOf({ isSyncOnly: false, maxMatchLength: 100, value: (t) => Promise.resolve(t) }),
    );
    overBacklog.masker.push("x".repeat(BACKLOG_CAP + 1));
    await settle();
    expect(overBacklog.out).toEqual([MASK_FAILED]);

    let flip = false;
    const contradicting = masker(
      maskOf({
        isSyncOnly: false,
        maxMatchLength: 10,
        value: (t: string) => Promise.resolve(flip ? `FLIP:${t}` : t),
      }),
    );
    contradicting.masker.push(`One. ${"a".repeat(200)}`);
    await settle();
    expect(contradicting.out).toEqual(["One. "]);
    flip = true;
    await contradicting.masker.end();
    expect(contradicting.out).toEqual(["One. ", MASK_FAILED]);

    const badRelease = masker(
      maskOf({
        isSyncOnly: false,
        valueOrThrow: () => Promise.reject(new Error("boom")),
      }),
      true,
    );
    await badRelease.masker.release("secret");
    expect(badRelease.out).toEqual([MASK_FAILED]);
  });

  it("async bounded mask caps shown context at WINDOW_CAP / 2 for very large maxMatchLength", async () => {
    let longestSeen = 0;
    const huge = masker(
      maskOf({
        isSyncOnly: false,
        maxMatchLength: 8000,
        value: (t: string) => {
          longestSeen = Math.max(longestSeen, t.length);
          return Promise.resolve(t);
        },
      }),
    );
    huge.masker.push(`One. ${"a".repeat(9000)}`);
    await settle();
    huge.masker.push(`Two. ${"b".repeat(9000)}`);
    await settle();
    huge.masker.push(`Three. ${"c".repeat(9000)}`);
    await settle();
    huge.masker.push(`Four. ${"d".repeat(9000)}`);
    await settle();
    await huge.masker.end();
    expect(huge.out.join("")).toBe(
      `One. ${"a".repeat(9000)}Two. ${"b".repeat(9000)}Three. ${"c".repeat(9000)}Four. ${"d".repeat(9000)}`,
    );
    // 4 * 8000 = 32000, capped at WINDOW_CAP / 2 = 8192 (so max seen stays well below WINDOW_CAP * 2 = 32768)
    expect(longestSeen).toBeLessThan(WINDOW_CAP * 2);
  });

  it("coalesces concurrent pushes, stays sticky on double failure, clears text after end, and handles window > WINDOW_CAP at end", async () => {
    let calls = 0;
    const coalesced = masker(
      maskOf({
        isSyncOnly: false,
        maxMatchLength: 10,
        value: (t: string) => {
          calls += 1;
          return Promise.resolve(t);
        },
      }),
    );
    coalesced.masker.push(`One. ${"a".repeat(LOOKAHEAD)}`);
    coalesced.masker.push(`Two. ${"b".repeat(LOOKAHEAD)}`);
    await settle();
    // with #isScheduled disabled, two separate drain looks would run for the two synchronous pushes
    expect(calls).toBeLessThanOrEqual(4);
    await coalesced.masker.end();
    const afterEnd = coalesced.out.length;
    await coalesced.masker.end();
    expect(coalesced.out).toHaveLength(afterEnd);

    // double failure: window hits cap AND mask rejects -> MASK_FAILED emitted only once
    const sticky = masker(
      maskOf({
        isSyncOnly: false,
        maxMatchLength: 10,
        value: (t: string) =>
          t.length >= WINDOW_CAP ? Promise.resolve("NOPE") : Promise.reject(new Error("boom")),
      }),
    );
    sticky.masker.push("z".repeat(WINDOW_CAP));
    await settle();
    await sticky.masker.end();
    expect(sticky.out).toEqual([MASK_FAILED]);

    // at end() with more than WINDOW_CAP queued and #drained(false) not yet run, must slice to WINDOW_CAP and fail closed
    const largeEnd = masker(
      maskOf({
        isSyncOnly: false,
        maxMatchLength: WINDOW_CAP + 1000,
        value: (t: string) => Promise.resolve(t),
      }),
    );
    largeEnd.masker.push("x".repeat(WINDOW_CAP + 500));
    await largeEnd.masker.end();
    expect(largeEnd.out).toEqual([MASK_FAILED]);
  });

  it("spacesUpTo never repeats a space, wholeAt checks text.charAt(at), ShownContext handles size 0 and clear, and provenCutOf short-circuits", async () => {
    const seen: string[] = [];
    const oneSpace = `${"a".repeat(20)} ${"b".repeat(LOOKAHEAD + 5)}`;
    settledOf(
      oneSpace,
      (t) => {
        seen.push(t);
        return t;
      },
      false,
    );
    // only one candidate space exists, so mask is called once for whole, once for prefix, once for suffix
    expect(seen).toHaveLength(3);

    // emoji earlier in text does not shift cut on a non-surrogate position
    const emojiText = `😀${"a".repeat(10)}`;
    expect([...placesUpTo(emojiText, 6)][0]).toBe(6);

    const ctx = new ShownContext(0);
    ctx.add({ raw: "ab", masked: "ab" });
    expect(ctx.text).toEqual({ raw: "", masked: "" });
    ctx.add({ raw: "cd", masked: "cd" });
    ctx.clear();
    expect(ctx.text).toEqual({ raw: "", masked: "" });

    let cutCalls = 0;
    const res1 = await provenCutOf(
      `One. ${"x".repeat(LOOKAHEAD)}`,
      () => {
        cutCalls += 1;
        return Promise.resolve("DIFFERENT");
      },
      { isLong: false, holdback: LOOKAHEAD, openAt: 999 },
      { raw: "a", masked: "a" },
    );
    expect(res1).toBe(NoCut.Unproven);
    expect(cutCalls).toBe(1);

    const cutSeen: string[] = [];
    const res2 = await provenCutOf(
      `One. ${"x".repeat(LOOKAHEAD)}`,
      (t) => {
        cutSeen.push(t);
        // whole matches shown ("a"), prefix contradicts shown ("Z")
        return Promise.resolve(t.includes("x") ? t : "Z");
      },
      { isLong: false, holdback: LOOKAHEAD, openAt: 999 },
      { raw: "a", masked: "a" },
    );
    expect(res2).toBe(NoCut.Unproven);
    // suffix after cut is never asked when prefix contradicted shown
    expect(cutSeen.some((t) => !t.startsWith("a"))).toBe(false);
  });
});
