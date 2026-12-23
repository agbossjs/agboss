/**
 * Review 0.1.4 (PR 1774, F1): a text with no whitespace — a language that writes none, minified JSON, a long digest — is shown while it is
 * said and is not lost at the window's cap. Where it is cut is still proven on the text at hand.
 */
import { describe, expect, it } from "vitest";
import { PiiAction, PiiKind, type PiiMatch } from "../../src/index.js";
import { observabilityMaskOf } from "../../src/pii/observability-mask.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { runtimePolicyOf, type RuntimePiiPolicy } from "../../src/pii/runtime-policy.js";
import { placesUpTo, WINDOW_CAP } from "../../src/run/stream/stream-mask-window.js";
import { StreamObservabilityMasker } from "../../src/run/stream/stream-observability-masker.js";

const nameIn = (text: string): PiiMatch[] =>
  [...text.matchAll(/田中太郎/gu)].map(({ index }) => ({ start: index, end: index + 4 }));

const detector = (): RuntimePiiPolicy =>
  runtimePolicyOf({
    meta: { name: "person-pii-policy", action: PiiAction.mask(), maxMatchLength: 64, deps: [] },
    instance: { findMatches: nameIn },
    key: "k",
  });
const emails = (): RuntimePiiPolicy =>
  runtimePolicyOf({
    meta: { name: "mail-pii-policy", rules: [PiiKind.Email.mask()], deps: [] },
    instance: {},
    key: "k",
  });
const maskOf = (...policies: RuntimePiiPolicy[]) =>
  observabilityMaskOf(new PiiPolicySet(policies, "field-key"));

async function said(mask: ReturnType<typeof maskOf>, text: string, size: number) {
  const out: string[] = [];
  const masker = new StreamObservabilityMasker(mask, (delta) => out.push(delta), false);
  for (let at = 0; at < text.length; at += size) {
    masker.push(text.slice(at, at + size));
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  const before = out.join("");
  await masker.end();
  return { before, out, shown: out.join("") };
}

describe("beside a project's detector", () => {
  it("a Japanese answer is shown while it is said, a name in it masked", async () => {
    const text = "日本語の文章です。田中太郎さん、これは長い回答です。".repeat(50);

    const { before, shown } = await said(maskOf(detector()), text, 4);

    expect(before.length).toBeGreaterThan(500);
    expect(shown).toBe(text.replaceAll("田中太郎", "<person>"));
  });

  it("a minified JSON answer past the window's cap arrives whole, each value in it masked", async () => {
    const items = Array.from({ length: 1000 }, (_, id) => ({
      id,
      name: `項目${String(id)}田中太郎`,
    }));
    const text = JSON.stringify(items);
    expect(text.length).toBeGreaterThan(WINDOW_CAP);

    const { shown } = await said(maskOf(detector()), text, 40);

    expect(shown).toBe(text.replaceAll("田中太郎", "<person>"));
  });
});

describe("with formats alone", () => {
  it("a run of letters and digits longer than any address is not held as one, nor lost", async () => {
    const text = "aB3dE5fG".repeat(4000);

    const { shown } = await said(maskOf(emails()), text, 100);

    expect(shown).toBe(text);
  });

  it("an address after such a run, and one as long as an address may be, are masked", async () => {
    const long = `${"a".repeat(180)}@example.com`;

    const { shown } = await said(maskOf(emails()), `${"x9".repeat(10_000)} ${long} end`, 50);

    expect(shown).toBe(`${"x9".repeat(10_000)} <email> end`);
  });
});

describe("placesUpTo", () => {
  it("steps back twice as far each time, from the limit to the text's beginning", () => {
    expect([...placesUpTo("x".repeat(20), 12)]).toEqual([12, 11, 10, 8, 4]);
    expect([...placesUpTo("x".repeat(20), 0)]).toEqual([]);
  });

  it("is never inside a character of two units", async () => {
    expect([...placesUpTo("ab😀cd", 3)]).toEqual([2, 2, 1]);

    const text = "😀".repeat(12_000);
    const { out, shown } = await said(maskOf(emails()), text, 97);

    expect(shown).toBe(text);
    // each delta begins and ends with a whole character
    for (const delta of out) expect(delta).toMatch(/^(?:\u{1f600})*$/u);
  });
});
