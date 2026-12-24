/**
 * Review 0.1.4 (PR 1774, B1): a value whose kind is told only once a later part of it arrived (a PEM block, a JWT, a
 * password after a gap) has no match while it is being said, so masking the two halves of a cut says nothing about it.
 * No cut lies after the place such a value may have begun, in the format window and beside a project's detector; a block
 * the text ends inside is masked too.
 */
import { describe, expect, it } from "vitest";
import {
  PiiAction,
  PiiKind,
  PiiPolicy,
  type PiiMatch,
  type PiiPolicyHandler,
  type PiiRule,
} from "../../src/index.js";
import { MASK_FAILED } from "../../src/pii/detector-timeout.js";
import { observabilityMaskOf } from "../../src/pii/observability-mask.js";
import { PiiPolicySet, type SensitiveValue } from "../../src/pii/policy-set.js";
import { runtimePolicyOf, type RuntimePiiPolicy } from "../../src/pii/runtime-policy.js";
import { WINDOW_CAP } from "../../src/run/stream/stream-mask-window.js";
import { StreamObservabilityMasker } from "../../src/run/stream/stream-observability-masker.js";
import { VirtualClock } from "../../src/testing/clock.js";

const clock = new VirtualClock();

const formats = (...rules: [PiiRule, ...PiiRule[]]): RuntimePiiPolicy =>
  runtimePolicyOf({
    meta: { name: "open-formats-pii-policy", rules, deps: [] },
    instance: {},
    key: "k",
    clock,
  });

/** A project's detector that finds nothing: the text goes the slow way, under a declared bound or none. */
@PiiPolicy({ name: "open-nothing-pii-policy", action: PiiAction.mask() })
class Nothing implements PiiPolicyHandler {
  findMatches(): readonly PiiMatch[] {
    return [];
  }
}
const nothing = (maxMatchLength?: number): RuntimePiiPolicy =>
  runtimePolicyOf({
    meta: {
      name: "open-nothing-pii-policy",
      action: PiiAction.mask(),
      deps: [],
      ...(maxMatchLength === undefined ? {} : { maxMatchLength }),
    },
    instance: new Nothing(),
    key: "k",
    clock,
  });

const maskOf = (policies: readonly RuntimePiiPolicy[], values: readonly SensitiveValue[] = []) =>
  observabilityMaskOf(new PiiPolicySet(policies, "field-key", values), undefined, clock);

const turn = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve));

/** `text` said in pieces of `size`, a turn of the loop after each: what was shown before the end, and in all. */
async function said(mask: ReturnType<typeof maskOf>, text: string, size = 7) {
  const out: string[] = [];
  const masker = new StreamObservabilityMasker(mask, (delta) => out.push(delta), false);
  for (let at = 0; at < text.length; at += size) {
    masker.push(text.slice(at, at + size));
    await turn();
  }
  const before = out.join("");
  await masker.end();
  return { before, shown: out.join(""), out };
}

const LINES = Array.from({ length: 25 }, (_, at) => `${"Ab3".repeat(20)}${String(1000 + at)}`);
const BEGIN = "-----BEGIN PRIVATE KEY-----";
const END = "-----END PRIVATE KEY-----";
const PEM = [BEGIN, ...LINES, END].join("\n");
const rawLines = (shown: string): number => LINES.filter((line) => shown.includes(line)).length;
const KEY = PiiKind.PrivateKey.mask();

describe.each([
  ["the format window", () => maskOf([formats(KEY)])],
  ["beside a detector with a declared bound", () => maskOf([formats(KEY), nothing(64)])],
  ["beside a detector with no bound", () => maskOf([formats(KEY), nothing()])],
])("a private key said in tokens: %s", (_name, mask) => {
  it("is masked, the text around it shown", async () => {
    const text = `Here is the key you asked for.\n${PEM}\n${"Keep it safe. ".repeat(20)}`;

    const { shown } = await said(mask(), text);

    expect(rawLines(shown)).toBe(0);
    expect(shown).toBe(text.replace(PEM, "<private-key>"));
  });

  it("whose END line never comes is masked to the end of the text", async () => {
    const { shown } = await said(mask(), `The key:\n${[BEGIN, ...LINES].join("\n")}`);

    expect(rawLines(shown)).toBe(0);
    expect(shown).toBe("The key:\n<private-key>");
  });
});

describe("a private key in a text that goes on", () => {
  it("the text before the BEGIN line is shown while the block is being said", async () => {
    const lead = "A plain sentence of words. ".repeat(20);

    const { before } = await said(maskOf([formats(KEY)]), `${lead}${BEGIN}\n${LINES.join("\n")}`);

    expect(before).toBe(lead);
  });

  it("a BEGIN line with a long label, still being said, blocks the cut too", async () => {
    const label = "VERY LONG ".repeat(20);
    const text = `Key: -----BEGIN ${label}PRIVATE KEY-----\n${LINES.join("\n")}\n-----END ${label}PRIVATE KEY-----`;

    const { shown } = await said(maskOf([formats(KEY)]), text);

    expect(shown).toBe("Key: <private-key>");
  });

  it.each([
    ["the format window", () => maskOf([formats(KEY)])],
    ["beside a bounded detector", () => maskOf([formats(KEY), nothing(64)])],
  ])("past the window's cap it is MASK_FAILED, and so is the rest: %s", async (_name, mask) => {
    const body = LINES.join("\n").repeat(Math.ceil(WINDOW_CAP / 1500) + 1);

    const { shown, out } = await said(mask(), `The key:\n${BEGIN}\n${body}\n${END}\nAfter it.`, 97);

    expect(rawLines(shown)).toBe(0);
    expect(shown).not.toContain("After it");
    expect(out).toContain(MASK_FAILED);
  });
});

const JWT = `eyJ${"hbGciOi".repeat(12)}.eyJ${"zdWIiOi".repeat(60)}.${"c2lnbmF0".repeat(12)}`;

describe.each([
  ["the format window", (rule: PiiRule) => maskOf([formats(rule)])],
  ["beside a bounded detector", (rule: PiiRule) => maskOf([formats(rule), nothing(64)])],
])("the other kinds told by their end: %s", (_name, mask) => {
  it("a password after a long gap", async () => {
    const text = `password:${"\n".repeat(300)}hunter2-secret and then more words`;

    const { shown } = await said(mask(PiiKind.Password.mask()), text);

    expect(shown).not.toContain("hunter2");
  });

  it("a gap before the sign as well", async () => {
    const text = `The password${" ".repeat(300)}: hunter2-secret and then more words`;

    expect((await said(mask(PiiKind.Password.mask()), text)).shown).not.toContain("hunter2");
  });

  it("coordinates with a long gap between them", async () => {
    const text = `At 32.08530,${"\n".repeat(300)}34.78180 there is a cafe`;

    const { shown } = await said(mask(PiiKind.GeoCoordinates.mask()), text);

    expect(shown).not.toContain("32.0853");
    expect(shown).not.toContain("34.7818");
  });
});

describe("a run with no whitespace that outgrows the window's cap", () => {
  const filler = '{"a":1},'.repeat(WINDOW_CAP / 8 - 20);

  it("a JWT that straddles the forced cut is never shown in part", async () => {
    const { shown } = await said(
      maskOf([formats(PiiKind.Jwt.mask())]),
      `${filler}"${JWT}"${filler}`,
      64,
    );

    expect(shown).not.toContain("eyJ");
    expect(shown).not.toContain("zdWIiOi");
    expect(shown).toBe(`${filler}"<jwt>"${filler}`);
  });

  it("an address with a long local part neither", async () => {
    const local = "abcdefgh".repeat(40);

    const { shown } = await said(
      maskOf([formats(PiiKind.Email.mask())]),
      `${filler}"${local}@example.com"${filler}`,
      64,
    );

    expect(shown).not.toContain("abcdefgh");
    expect(shown).toBe(`${filler}"<email>"${filler}`);
  });
});

describe("a sensitive value longer than the lookahead", () => {
  it.each([
    ["the format window", []],
    ["beside a bounded detector", [nothing(64)]],
  ])("is never shown in part: %s", async (_name, policies) => {
    const value = "12 Long Street, flat 3. ".repeat(12).trimEnd();
    const mask = maskOf(policies, [{ value, label: "address", action: PiiAction.mask() }]);

    const { shown } = await said(mask, `He lives at ${value} and works from home`);

    expect(shown).toBe("He lives at <address> and works from home");
  });
});
