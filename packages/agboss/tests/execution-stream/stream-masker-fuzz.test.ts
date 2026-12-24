/**
 * Review 0.1.4: a seeded corpus of texts with values of every format, known values and a project's names in them, said in tokens of every
 * size: the stream shows exactly what the whole text masked at once shows, and no part of a value — as plain text and as JSON.
 */
import { describe, expect, it } from "vitest";
import { PiiAction, PiiKind, type PiiMatch, type PiiRule } from "../../src/index.js";
import { observabilityMaskOf } from "../../src/pii/observability-mask.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { runtimePolicyOf, type RuntimePiiPolicy } from "../../src/pii/runtime-policy.js";
import { FORMAT_DETECTORS } from "../../src/pii/detectors/formats.js";
import { StreamObservabilityMasker } from "../../src/run/stream/stream-observability-masker.js";

type Next = (below: number) => number;

/** Numbers from a seed (mulberry32): the same corpus in every run. */
function seeded(seed: number): Next {
  let state = seed;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296) * below);
  };
}
const oneOf = (next: Next, items: readonly string[]): string => items[next(items.length)] ?? "";
const LETTERS = "ABCDEFGHIJKLMNOPabcdefghijklmnop0123456789";
const letters = (next: Next, length: number): string =>
  Array.from({ length }, () => LETTERS.charAt(next(LETTERS.length))).join("");

const NAME = "Zebulon Q. Xanthopoulos-Featherstonehaugh";
/** A known value of characters JSON writes with escapes. */
const HOUSE = 'Robert "Kestrel" O\\Neil\n12 Rue Zoé\tLot 7';
const PHRASE = `Vault phrase: ${"correct horse. battery staple! ".repeat(8)}end`;

/** What a password in quotes may hold between its first and last letters. */
const IN_PASSWORD = [
  '"',
  "\\",
  '\\"',
  "\n",
  " ",
  "u0022",
  ":",
  ",",
  "}",
  '"password":"',
  "日本",
  "\u{1f600}",
];

/** `text` as JSON of any sort writes it, up to three strings deep: its quotes, its signs and its letters beyond ASCII perhaps as codes. */
function written(text: string, next: Next): string {
  let json = text;
  for (let depth = next(4); depth > 0; depth -= 1) {
    json = JSON.stringify(json).slice(1, -1);
    if (next(3) === 0) json = json.replaceAll('\\"', String.raw`\u0022`);
    if (next(3) === 0) json = json.replace(/[\u0080-\uffff]/g, codeOf);
    if (next(3) === 0) json = json.replace(/[+@&'<>]/g, codeOf);
  }
  return json;
}
const codeOf = (char: string): string => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`;

/** What one text may hold: a value and the pieces of it that must not be shown. */
const SECRETS: readonly ((next: Next) => readonly [string, readonly string[]])[] = [
  () => ["alice.wonder@example-corp.com", ["alice.wonder"]],
  (next) => [
    written(oneOf(next, ["victor+news@mail.example.co.uk", "o'hara+x@example.com"]), next),
    ["victor", "news", "hara", "example.co"],
  ],
  (next) => [
    written(oneOf(next, ["+1 (415) 555-2671", "+972505509421"]), next),
    ["555-2671", "05509"],
  ],
  () => ["123-45-6789", ["45-6789"]],
  () => ["912-70-1234", ["70-1234"]],
  () => ["AB 12 34 56 C", ["34 56"]],
  () => ["123456782", ["123456782"]],
  (next) => [oneOf(next, ["4111 1111 1111 1111", "4111111111111111"]), ["111111", "1111 1111"]],
  () => ["GB82 WEST 1234 5698 7654 32", ["5698 7654"]],
  () => ["DEUTDEFF500", ["DEUTDEFF"]],
  () => ["12-3456789", ["3456789"]],
  (next) => [
    oneOf(next, ["192.168.100.200", "2001:0db8:85a3:0000:0000:8a2e:0370:7334"]),
    ["168.100", "85a3"],
  ],
  () => ["00:1A:2B:3C:4D:5E", ["2B:3C"]],
  (next) => [
    `32.085300,${oneOf(next, ["", " ", " ".repeat(150), "\n", "\r\n\t"])}34.781768`,
    ["34.781768"],
  ],
  (next) => [oneOf(next, ["+1 (415) 555-2671", "+972 54 123 4567"]), ["555-2671", "123 4567"]],
  (next) => {
    const secret = letters(next, 48);
    return [`sk-${secret}`, [secret.slice(0, 12), secret.slice(-12)]];
  },
  (next) => {
    const [body, sign] = [letters(next, 20 + next(500)), letters(next, 43)];
    return [`eyJ${letters(next, 20)}.eyJ${body}.${sign}`, [body.slice(-12), sign.slice(0, 12)]];
  },
  (next) => {
    const lines = Array.from({ length: 1 + next(20) }, () => letters(next, 64));
    const end = next(5) > 0 ? "-----END RSA PRIVATE KEY-----" : "";
    return [
      `-----BEGIN RSA PRIVATE KEY-----\n${lines.join("\n")}\n${end}`,
      lines.map((line) => line.slice(0, 16)),
    ];
  },
  (next) => {
    const secret = `hunter2${letters(next, 8)}`;
    return [`password${oneOf(next, [" : ", ":", "=", `:${" ".repeat(200)}`])}${secret}`, [secret]];
  },
  // a password in JSON, up to three strings deep, holding anything; now and then cut off
  (next) => {
    const inside = Array.from({ length: next(6) }, () => oneOf(next, IN_PASSWORD)).join("");
    const [first, last] = [`Kx7${letters(next, 9)}`, `Zq4${letters(next, 9)}`];
    const name = oneOf(next, ["password", "Passwd", "PWD"]);
    const gap = oneOf(next, ["", " ", "\n", " ".repeat(180)]);
    let json = `{"id":1,"${name}"${gap}:${gap}${JSON.stringify(first + inside + last)}`;
    if (next(8) > 0) json += ',"ok":true}';
    else json = json.slice(0, -1);
    for (let depth = next(4); depth > 0; depth -= 1) json = JSON.stringify(json).slice(1, -1);
    return [json, [first, last]];
  },
  // a password whose first letters read as another format's whole value
  (next) => [`password: sk-${letters(next, 40 + next(200))}!Tail9xSecret`, ["Tail9xSecret"]],
  () => [NAME, ["Xanthopoulos"]],
  () => [PHRASE, ["battery staple"]],
  (next) => [written(HOUSE, next), ["Kestrel", "Neil", "12 Rue"]],
  () => ["Dr. Alice Smithson", ["Smithson"]],
];
const WORDS = [
  ..."the a quick brown fox. jumps over! lazy dog? password BEGIN END ----- eyJ sk- 12 3.14159 2026-12-24 32.08 @ , : =".split(
    " ",
  ),
  "\n",
  "\r\n",
  "\t",
  "\u{1f600}",
  "日本語",
  "文章です。",
  "_",
  "\\",
];

/** One text of the corpus, and what of it must never be shown. */
function corpusText(next: Next): { readonly text: string; readonly hidden: readonly string[] } {
  const words = (): string =>
    Array.from({ length: next(50) }, () => oneOf(next, WORDS) + (next(5) > 0 ? " " : "")).join("");
  const hidden: string[] = [];
  let text = words();
  for (let part = 0; part <= next(4); part += 1) {
    const [value, pieces] = SECRETS[next(SECRETS.length)]?.(next) ?? ["", []];
    hidden.push(...pieces);
    text += `${oneOf(next, [" ", "\n", "\r\n", ": ", "("])}${value}${oneOf(next, [" ", "\n", ". ", ", ", ") "])}${words()}`;
  }
  return { text: next(2) === 0 ? text : `{"text":"${written(text, next)}"}`, hidden };
}

const names = (text: string): PiiMatch[] =>
  [...text.matchAll(/Dr\. [A-Z][a-z]+ [A-Z][a-z]+/g)].map((match) => ({
    start: match.index,
    end: match.index + match[0].length,
  }));
const formats = runtimePolicyOf({
  meta: {
    name: "formats-pii-policy",
    rules: FORMAT_DETECTORS.map(({ kind }) => kind.mask()) as [PiiRule, ...PiiRule[]],
    deps: [],
  },
  instance: {},
  key: "k",
});
const custom = (isLater: boolean, bound: { readonly maxMatchLength?: number }): RuntimePiiPolicy =>
  runtimePolicyOf({
    meta: { name: "name-pii-policy", action: PiiAction.mask(), deps: [], ...bound },
    instance: {
      findMatches: (text: string) => (isLater ? Promise.resolve(names(text)) : names(text)),
    },
    key: "k",
  });
const VALUES = [
  { label: "name", value: NAME, action: PiiAction.mask() },
  { label: "phrase", value: PHRASE, action: PiiAction.mask() },
  { label: "house", value: HOUSE, action: PiiAction.mask() },
];
const maskOf = (...policies: RuntimePiiPolicy[]) =>
  observabilityMaskOf(new PiiPolicySet([formats, ...policies], "field-key", VALUES));

const turn = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve));

async function said(mask: ReturnType<typeof maskOf>, text: string, next: Next): Promise<string> {
  const out: string[] = [];
  const masker = new StreamObservabilityMasker(mask, (delta) => out.push(delta), false);
  const most = [1, 8, 60, 200][next(4)] ?? 8;
  for (let at = 0; at < text.length;) {
    const size = 1 + next(most);
    masker.push(text.slice(at, at + size));
    at += size;
    if (next(4) === 0) await turn();
  }
  await masker.end();
  return out.join("");
}

describe.each([
  ["formats and known values", () => maskOf(), 250],
  ["beside a detector with a bound", () => maskOf(custom(false, { maxMatchLength: 40 })), 80],
  ["beside a detector that answers later", () => maskOf(custom(true, { maxMatchLength: 40 })), 40],
  ["beside a detector with no bound", () => maskOf(custom(true, {})), 80],
] as const)("%s", (name, maskMade, runs) => {
  it("the stream shows what the whole text shows, and no part of a value", async () => {
    const next = seeded(1813);
    const mask = maskMade();
    for (let index = 0; index < runs; index += 1) {
      const { text, hidden } = corpusText(next);
      const shown = await said(mask, text, next);
      expect({ index, shown }).toEqual({ index, shown: String(await mask.value(text)) });
      const isNamed = name !== "formats and known values";
      const clear = hidden.filter(
        (piece) => (isNamed || piece !== "Smithson") && shown.includes(piece),
      );
      expect({ index, text, clear }).toEqual({ index, text, clear: [] });
    }
  });
});
