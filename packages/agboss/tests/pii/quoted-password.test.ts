/**
 * Spec answer r3 (2026-12-24): a password written as JSON writes it, `"password": "…"`, is masked to its closing quote, whatever it holds,
 * at every depth of JSON inside JSON and in chunks of every size; a value cut off is masked to the text's end.
 */
import { describe, expect, it } from "vitest";
import { PiiKind } from "../../src/index.js";
import { ToolMessage } from "../../src/langchain-adapter/messages.js";
import { maskForModel } from "../../src/pii/model-boundary.js";
import { observabilityMaskOf } from "../../src/pii/observability-mask.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { runtimePolicyOf } from "../../src/pii/runtime-policy.js";
import { StreamObservabilityMasker } from "../../src/run/stream/stream-observability-masker.js";

const setOf = (rule = PiiKind.Password.mask()): PiiPolicySet =>
  new PiiPolicySet(
    [
      runtimePolicyOf({
        meta: { name: "secret-pii-policy", rules: [rule], deps: [] },
        instance: {},
        key: "k",
      }),
    ],
    "field-key",
  );
const mask = observabilityMaskOf(setOf());

async function streamed(text: string, size: number): Promise<string> {
  const out: string[] = [];
  const masker = new StreamObservabilityMasker(mask, (delta) => out.push(delta), false);
  for (let at = 0; at < text.length; at += size) masker.push(text.slice(at, at + size));
  await masker.end();
  return out.join("");
}

/** `text` as the inside of a JSON string, `depth` times over. */
const nested = (text: string, depth: number): string =>
  depth === 0 ? text : nested(JSON.stringify(text).slice(1, -1), depth - 1);
/** The same by an encoder that writes a quote as `\u0022`. */
const nestedInHex = (text: string, depth: number): string =>
  depth === 0
    ? text
    : nestedInHex(text.replaceAll("\\", "\\\\").replaceAll('"', String.raw`\u0022`), depth - 1);

/** What a password may hold: what ends a word, a string or an escape somewhere else. */
const PASSWORDS = [
  "hunter2",
  "two words, and more",
  'a"quote',
  '"',
  '""quotes""',
  "back\\slash",
  "ends in a backslash\\",
  'both\\"',
  '\\\\"\\',
  "line\nbreak\ttab",
  '","user":"root',
  '"password":"inner"',
  String.raw`\u0022`,
  "日本語 \u{1f600}",
  "{}[]:,",
  "x password=y",
  'password=a "b" pwd: c',
  '{"password":"password=in"}',
];
const DEPTHS = [0, 1, 2, 3];
const SIZES = [1, 2, 3, 5, 7, 64];

describe.each(DEPTHS)("written %i strings deep", (depth) => {
  it.each(PASSWORDS)("%j is masked whole, nothing around it changed", async (password) => {
    const json = (value: string): string =>
      JSON.stringify({ user: "root", password: value, next: "stays" });
    for (const nest of [nested, nestedInHex]) {
      const text = nest(json(password), depth);
      const shown = nest(json("<password>"), depth);
      expect(mask.text(text)).toBe(shown);
      const more = " And one more plain sentence.".repeat(8);
      for (const size of SIZES) expect(await streamed(text + more, size)).toBe(shown + more);
    }
  });

  it("a value cut off anywhere is masked to the end of the text", async () => {
    const head = nested('{"password": "', depth);
    const value = nested('correct "horse" \\ staple', depth + 1);
    for (let end = 1; end <= value.length; end += 1) {
      const text = `${head}${value.slice(0, end)}`;
      expect(mask.text(text)).toBe(`${head}<password>`);
      expect(await streamed(text, 3)).toBe(`${head}<password>`);
    }
  });
});

describe("the form", () => {
  it.each([
    ['"password": "x y"', '"password": "<password>"'],
    ['"Passwd" : "x y"', '"Passwd" : "<password>"'],
    ['"PWD":\n\t"x y"', '"PWD":\n\t"<password>"'],
    [String.raw`"pwd":\n\t"x y"`, String.raw`"pwd":\n\t"<password>"`],
  ])("%s", (text, shown) => {
    expect(mask.text(text)).toBe(shown);
  });

  it.each([
    '"password": ""',
    '"password": null, "x": "y z"',
    '"password": 12345, "x": "y z"',
    '"password": {"type": "string"}, "x": "y z"',
    '"password": ["a b"]',
    '"password", "x": "y z"',
    '"password_hint": "x y"',
    '"user password": "x y"',
  ])("is a string value under exactly the name: %s stays", (text) => {
    expect(mask.text(text)).toBe(text);
  });

  it("two in one text are masked each, what is between them stays", () => {
    expect(mask.text('[{"password":"a b"},{"id":7,"pwd":"c d"}]')).toBe(
      '[{"password":"<password>"},{"id":7,"pwd":"<password>"}]',
    );
  });

  it("a string that ends around a value cut off ends the value", () => {
    const text = JSON.stringify({ result: '{"password":"cut of', next: "stays" });
    expect(JSON.parse(mask.text(text))).toEqual({
      result: '{"password":"<password>',
      next: "stays",
    });
  });

  it("a gap of any length before the value waits in the stream", async () => {
    for (const gap of [" ", "\\n", "\\u000a"]) {
      const text = `"password"${gap.repeat(150)}:${gap.repeat(150)}"open sesame" is it.`;
      expect(await streamed(text, 5)).toBe(text.replace("open sesame", "<password>"));
    }
  });
});

describe("the bare form, its name again inside what looks like the value", () => {
  it.each([
    ["password : (password: hunter2 ok", "password : <password>password: <password> ok"],
    ["pwd=[password=hunter2] ok", "pwd=<password>password=<password> ok"],
    ["password=a,password=b ok", "password=<password>password=<password> ok"],
    ["password=my-password ok", "password=<password> ok"],
  ])("%s", async (text, shown) => {
    expect(mask.text(text)).toBe(shown);
    expect(await streamed(`${text}${" and more".repeat(20)}`, 3)).toBe(
      `${shown}${" and more".repeat(20)}`,
    );
  });
});

describe("a text that is about passwords", () => {
  // nothing tells a word from a weak password: the word is masked, and the JSON around it stays whole
  it.each([
    [
      { errors: { password: "required" }, code: 400 },
      { errors: { password: "<password>" }, code: 400 },
    ],
    [
      { password: "string", email: "string" },
      { password: "<password>", email: "string" },
    ],
    [
      { password: { type: "string", minLength: 8 } },
      { password: { type: "string", minLength: 8 } },
    ],
  ])("%j", (value, shown) => {
    expect(JSON.parse(mask.text(JSON.stringify(value)))).toEqual(shown);
  });

  it("is refused by a block rule, as a password is", async () => {
    const message = new ToolMessage({
      tool_call_id: "1",
      content: '{"password":"required"}',
    });
    expect(
      (await maskForModel(setOf(PiiKind.Password.block()), [message], {})).blocked,
    ).toHaveLength(1);
  });
});

describe("written by Gson, whose default writes =, ', <, > and & as codes", () => {
  /** The inside of a JSON string as Gson writes it. */
  const gson = (text: string): string =>
    JSON.stringify(text).replace(/[=<>&']/g, (sign) => `\\u00${sign.charCodeAt(0).toString(16)}`);
  const KEY = `sk-${"a1B2".repeat(6)}`;
  const JWT = "eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl";
  const all = observabilityMaskOf(
    new PiiPolicySet(
      [
        runtimePolicyOf({
          meta: {
            name: "secret-pii-policy",
            rules: [PiiKind.Password.mask(), PiiKind.ApiKey.mask(), PiiKind.Jwt.mask()],
            deps: [],
          },
          instance: {},
          key: "k",
        }),
      ],
      "field-key",
    ),
  );
  const VALUES: readonly (readonly [string, string])[] = [
    ["password=hunter2", "hunter2"],
    ["Passwd='hunter2'", "hunter2"],
    ["pwd = hunter2&x=1", "hunter2"],
    ["password: a<b=c", "a<b=c"],
    [`token=${JWT}`, JWT],
    [`key=${KEY}`, KEY],
    [`api_key='${KEY}'`, KEY],
  ];

  it.each(VALUES)("%s", async (said, secret) => {
    const value = gson(secret).slice(1, -1);
    for (const depth of [0, 1, 2]) {
      const text = nested(`{"note":${gson(`the ${said} was set`)},"next":"stays"}`, depth);
      const hidden = nested(value, depth);
      const shown = all.text(text);
      expect(text).toContain(hidden);
      expect(shown).not.toContain(hidden);
      expect(shown).toContain(nested(' was set","next":"stays"}', depth));
      const out: string[] = [];
      const masker = new StreamObservabilityMasker(all, (delta) => out.push(delta), false);
      for (const char of text) masker.push(char);
      await masker.end();
      expect(out.join("")).toBe(shown);
    }
  });

  it("a code that makes no password is left as it stands", () => {
    for (const text of [String.raw`a\u003db`, String.raw`the password\u0027s length`])
      expect(all.text(text)).toBe(text);
  });
});
