/**
 * Review 0.1.4 (PR 1774): the text after a BEGIN line is read forward once, whatever it holds — the time of a text four times as long is
 * about four times as long —, and the reader written by hand finds every key the pattern it replaced found.
 */
import { describe, expect, it } from "vitest";
import { findFormatRanges } from "../../src/pii/detectors/find.js";
import { keyTextFrom, openPrivateKeyAt } from "../../src/pii/detectors/private-key.js";
import { PiiKind } from "../../src/pii/kinds.js";
import { keyTextByPattern } from "./private-key-by-pattern.js";

const BEGIN = "-----BEGIN PRIVATE KEY-----";
const LINE = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC";
const KEY = new Set([PiiKind.PrivateKey]);

/** One text of about `size` characters: `lead`, then `unit` again and again, and a word that makes a reader that guessed go back. */
const long = (lead: string, unit: string, size: number): string =>
  `${lead}${unit.repeat(Math.ceil(size / unit.length))} x`;

/** The shortest of a few readings of each text, taken in turns: what else the machine does lengthens one, not all. */
function readingTimes(...texts: readonly string[]): number[] {
  const best = texts.map(() => Number.POSITIVE_INFINITY);
  for (let round = 0; round < 7; round += 1)
    texts.forEach((text, index) => {
      const start = performance.now();
      for (let again = 0; again < 3; again += 1) {
        findFormatRanges(text, KEY);
        openPrivateKeyAt(text);
      }
      best[index] = Math.min(best[index] ?? 0, performance.now() - start);
    });
  return best;
}

/** Between the four times of a reading in one pass and the sixteen of one that begins again at every character. */
const NEAR_LINEAR = 10;

const LEADS: readonly (readonly [string, string])[] = [
  ["a BEGIN line", BEGIN],
  ["a line of a key", `${BEGIN}\n${LINE}`],
  ["two numbered lines", `${BEGIN}\n1: ${LINE}\n2: ${LINE}\n`],
  [
    "lines set off by an escape that ends with a digit",
    `${BEGIN}\\u0009${LINE}\\u0009${LINE}\\u000`,
  ],
];
const UNITS: readonly (readonly [string, string])[] = [
  ["backslashes", "\\"],
  ["escaped slashes", "\\/"],
  ["digits", "7"],
  ["base64 characters", "aB3+"],
  ["equals signs", "="],
  ["spaces", " "],
  ["line breaks", "\n"],
  ["dashes", "-"],
  ["short words", "aB3 "],
  ["numbers", "12: "],
  ["BEGIN lines", `${BEGIN}\n`],
  ["beginnings of a BEGIN line", "-----BEGIN "],
  ["beginnings of an END line", "-----END "],
  ["a label's letters", "PRIVATE KEY "],
  ["lines of a key", `${LINE}\n`],
];

describe.each(LEADS)("after %s", (_lead, lead) => {
  it.each(UNITS)("a long run of %s is read in one pass", (_name, unit) => {
    const [short = 0, whole = 0] = readingTimes(
      long(lead, unit, 40_000),
      long(lead, unit, 160_000),
    );
    // a reading too short to measure (it stopped within reach) is as good as linear
    const bound = Math.max(short, 0.2) * NEAR_LINEAR;

    expect(whole).toBeLessThan(bound);
  });
});

/** Numbers from a seed (mulberry32): the same corpus in every run. */
function seeded(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296) * below);
  };
}

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const AFTER = [
  "",
  " ok",
  "\n",
  "\n\nThanks for it.",
  "...",
  String.raw`\n"}`,
  `\n${BEGIN}\n${LINE}`,
];

/** The text after a BEGIN line: a key's lines, whole or cut, set off in one of the ways tools write them, and words around them. */
function corpusText(next: (below: number) => number): string {
  const base64 = (length: number): string =>
    Array.from({ length }, () => BASE64.charAt(next(BASE64.length))).join("");
  const gaps: readonly ((line: number) => string)[] = [
    () => "\n",
    () => "\r\n",
    () => String.raw`\n`,
    () => String.raw`\\r\\n`,
    () => String.raw`\u000a`,
    () => String.raw`\u0009`,
    () => " ",
    () => "\n> ",
    () => "<br/>\n",
    (line) => `\n${String(line)}: `,
    (line) => `\n${String(line).padStart(4)} | `,
    (line) => `\n2026-12-24T10:00:${String(line + 10)}.${String(next(1000))}Z INFO [w-1] `,
    () => " ".repeat(next(1100)),
  ];
  const gap = gaps[next(gaps.length)] ?? (() => "\n");
  const width = [24, 48, 64, 76][next(4)] ?? 64;
  const lines = Array.from({ length: next(6) }, () => base64(width));
  if (next(3) > 0) lines.push(base64(next(24)));
  const words = next(4) === 0 ? " a comment, 12 words or so" : "";
  const body = lines.map((line, at) => `${gap(at + 1)}${line}`).join("");
  return `${words}${body}${AFTER[next(AFTER.length)] ?? ""}`;
}

describe("the reader written by hand", () => {
  it("loses no part of a key the pattern built from the text found, whole and cut at any place", () => {
    const next = seeded(1774);
    for (let index = 0; index < 3000; index += 1) {
      const whole = corpusText(next);
      for (const text of [whole, whole.slice(0, next(whole.length + 1))]) {
        const scanned = keyTextFrom(text, 0);
        const before = keyTextByPattern(text, 0);
        // the pattern took the beginning of an escape cut in two for a line; nothing else it found is left
        const left = text.slice(scanned.end ?? 0, before.end ?? 0);
        expect({ text, left }).toEqual({ text, left: left.startsWith("\\u0") ? left : "" });
        expect(scanned.isOpen).toBe(before.isOpen);
        expect(scanned.end === undefined).toBe(before.end === undefined);
        // and the scanner takes no more than a last line the pattern cut short
        const more = text.slice(before.end ?? 0, scanned.end ?? 0);
        expect({ text, more }).toEqual({ text, more: /[0-9+/=][^\n]*$/.test(more) ? more : "" });
      }
    }
  });
});
