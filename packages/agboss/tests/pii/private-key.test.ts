/**
 * Review 0.1.4 (PR 1774, C1): a private key cut short is masked to its last line, whatever stands between its lines (line numbers, a
 * log's prefix, markup); a BEGIN line that ordinary text only names hides nothing after it and refuses nothing.
 */
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PiiKind, type PiiRule } from "../../src/index.js";
import { SystemMessage } from "../../src/langchain-adapter/messages.js";
import { openPrivateKeyAt } from "../../src/pii/detectors/private-key.js";
import { maskForModel } from "../../src/pii/model-boundary.js";
import { observabilityMaskOf } from "../../src/pii/observability-mask.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { runtimePolicyOf } from "../../src/pii/runtime-policy.js";
import { seeded } from "../helpers/seeded.js";
import { StreamObservabilityMasker } from "../../src/run/stream/stream-observability-masker.js";

const setOf = (rule: PiiRule): PiiPolicySet =>
  new PiiPolicySet(
    [
      runtimePolicyOf({
        meta: { name: "key-pii-policy", rules: [rule], deps: [] },
        instance: {},
        key: "k",
      }),
    ],
    "field-key",
  );
const set = setOf(PiiKind.PrivateKey.mask());
const mask = observabilityMaskOf(set);

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BEGIN = "-----BEGIN PRIVATE KEY-----";
const END = "-----END PRIVATE KEY-----";
const LINES = [
  "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC",
  "BKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj",
  "MzEfYyjiWA4R4",
];

/** `text` said in pieces of `size`: what was shown in all. */
async function streamed(text: string, size = 5): Promise<string> {
  const out: string[] = [];
  const masker = new StreamObservabilityMasker(mask, (delta) => out.push(delta), false);
  for (let at = 0; at < text.length; at += size) masker.push(text.slice(at, at + size));
  await masker.end();
  return out.join("");
}

describe("a BEGIN line in ordinary text", () => {
  const RULE = `Never print text that starts with ${BEGIN} to a user. Always answer in French. The refund limit is 100 EUR.`;

  it.each([
    ["an instruction", RULE],
    [
      "at the end of a line",
      `A PEM key starts with ${BEGIN}\nand ends with another line. Read on.`,
    ],
    ["at the end of the text", `It starts with ${BEGIN}`],
    ["with an ellipsis", `${BEGIN} ... base64 ... and so on`],
    [
      "beside a certificate",
      `${BEGIN}\n-----BEGIN CERTIFICATE-----\nMIIDdzCCAl+gAwIBAgIEAgAAuTANBgkq`,
    ],
    [
      "before long words, names and a path",
      `${BEGIN} is refused: internationalization, getPrivateKeyFromStore(), INTERNAL_CONFIGURATION, docs/security/privateKeys/readme.`,
    ],
  ])("%s: nothing is hidden, whole and said in tokens", async (_name, text) => {
    expect(mask.text(text)).toBe(text);
    expect(await streamed(text)).toBe(text);
  });

  it("reaches the model whole, and a block rule does not refuse it", async () => {
    const masked = await maskForModel(set, [new SystemMessage(RULE)], {});
    expect(masked.messages[0]?.content).toBe(RULE);

    const blocking = setOf(PiiKind.PrivateKey.block());
    const { blocked } = await maskForModel(blocking, [new SystemMessage(RULE)], {});
    expect(blocked).toEqual([]);
  });

  it("does not hold a long answer after it", async () => {
    const out: string[] = [];
    const masker = new StreamObservabilityMasker(mask, (delta) => out.push(delta), false);
    masker.push(`${RULE} ${"And one more plain sentence. ".repeat(60)}`);

    expect(out.join("")).toContain("Always answer in French.");
    await masker.end();
  });
});

const pem = (key: {
  export(options: { type: "pkcs8"; format: "pem" }): string | Buffer;
}): string[] =>
  String(key.export({ type: "pkcs8", format: "pem" }))
    .trim()
    .split("\n");
/** Keys of a size in use, made for this run. */
const KEYS: readonly (readonly [string, readonly string[]])[] = [
  ["a 2048-bit RSA key", pem(generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey)],
  ["an EC key", pem(generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey)],
  ["an Ed25519 key", pem(generateKeyPairSync("ed25519").privateKey)],
];

/** How a tool or a person writes a key's lines. */
const WRITTEN: readonly (readonly [string, (lines: readonly string[]) => string])[] = [
  ["as they are", (lines) => lines.join("\n")],
  ["with CRLF", (lines) => lines.join("\r\n")],
  ["in JSON", (lines) => lines.join(String.raw`\n`)],
  ["in JSON inside JSON", (lines) => lines.join(String.raw`\\r\\n`)],
  ["with a unicode escape", (lines) => lines.join(String.raw`\u000a`)],
  ["on one line", (lines) => lines.join(" ")],
  ["indented", (lines) => lines.join("\n    ")],
  ["as strings of code", (lines) => lines.map((line) => `"${line}\\n" +`).join("\n  ")],
  ["quoted in a mail", (lines) => lines.map((line) => `> ${line}`).join("\n")],
  [
    "with line numbers",
    (lines) => lines.map((line, at) => `${String(at + 1)}: ${line}`).join("\n"),
  ],
  [
    "with numbers in a column",
    (lines) => lines.map((line, at) => `${String(at + 1).padStart(4)} | ${line}`).join("\n"),
  ],
  [
    "with a log's prefix",
    (lines) =>
      lines
        .map(
          (line, at) => `2026-12-24T10:00:${String(at + 10)}.123Z INFO  [worker-1] stdout: ${line}`,
        )
        .join("\n"),
  ],
  ["with HTML breaks", (lines) => lines.join("<br/>\n")],
  [
    "in HTML elements",
    (lines) => lines.map((line) => `<span class="line">${line}</span>`).join(""),
  ],
  [
    "after a comment",
    ([begin = "", ...lines]) =>
      [begin, "# made for the test server, do not share", ...lines].join("\n"),
  ],
];

/** The pieces of the key's body of 16 characters that `shown` still holds. */
function piecesIn(shown: string, body: readonly string[]): string[] {
  return body.flatMap((line) =>
    Array.from({ length: Math.max(0, line.length - 15) }, (_, at) =>
      line.slice(at, at + 16),
    ).filter((piece) => shown.includes(piece)),
  );
}

describe.each(KEYS)("%s cut short", (_key, lines) => {
  const body = lines.slice(1, -1);

  it.each(WRITTEN)("%s: no part of it is shown, wherever it was cut", async (_name, write) => {
    const text = write(lines.slice(0, -1));
    const begin = text.indexOf("KEY-----");
    // every place of the first and the last lines, one of each eleven between them
    const places = Array.from({ length: text.length - begin }, (_, at) => begin + at + 1).filter(
      (at) => at < begin + 250 || at > text.length - 90 || at % 11 === 0,
    );
    for (const at of places) expect(piecesIn(mask.text(text.slice(0, at)), body)).toEqual([]);

    const said = `The key:\n${text}`;
    for (const size of [1, 7, 64]) expect(piecesIn(await streamed(said, size), body)).toEqual([]);
  });

  it.each(WRITTEN)("%s: nor is it while an answer goes on after it", async (_name, write) => {
    const text = `${write(lines.slice(0, -1))}\n\n${"That is all I have of it. ".repeat(80)}`;

    const shown = await streamed(text);

    expect(piecesIn(shown, body)).toEqual([]);
    expect(shown).toBe(mask.text(text));
    expect(shown).toContain("That is all I have of it.");
  });
});

describe("what is masked with a key cut short", () => {
  it("the words after it are kept", async () => {
    const text = `The key: ${[BEGIN, ...LINES.slice(0, 2)].join("\n")} is what I have.`;

    expect(mask.text(text)).toBe("The key: <private-key> is what I have.");
    expect(await streamed(text)).toBe("The key: <private-key> is what I have.");
  });

  it.each([
    ["plain", "\n"],
    ["quoted", "\n> "],
    ["numbered", "\n7: "],
  ])("its last line, shorter than the others: %s", (_name, gap) => {
    const text = `${[BEGIN, ...LINES].join(gap)}\n\n[truncated] by the tool`;

    expect(mask.text(text)).toBe("<private-key>\n\n[truncated] by the tool");
  });

  it("a line of it that holds no digit, or no small letter", () => {
    const key = [BEGIN, ...LINES.slice(0, 2)].join("\n1: ");

    expect(mask.text(`${key}\n1: QWERTYuiopASDFGHjkl`)).toBe("<private-key>");
    expect(mask.text(`${key}\nstdout: QWERTYUIOPASDFGH`)).toBe("<private-key>");
  });

  it("a last line that a word follows, when it cannot be a word itself", () => {
    const key = [BEGIN, ...LINES.slice(0, 2)].join("\n");

    expect(mask.text(`${key}\nq/cEysNsg5blK ok`)).toBe("<private-key> ok");
  });

  it("a sentence on the next line is no last line of it", () => {
    const key = [BEGIN, ...LINES.slice(0, 2)].join("\n");

    expect(mask.text(`${key}\nThanks for it.`)).toBe("<private-key>\nThanks for it.");
  });

  it.each(["\n", "\r\n", String.raw`\n`])("an encrypted PEM's header lines (%j)", (lineBreak) => {
    const begin = "-----BEGIN RSA PRIVATE KEY-----";
    const headers = ["Proc-Type: 4,ENCRYPTED", "DEK-Info: AES-128-CBC,0A1B2C3D4E5F6071", ""];

    expect(mask.text([begin, ...headers, ...LINES].join(lineBreak))).toBe("<private-key>");
  });

  it("a PGP key's block, with its own header lines", () => {
    const begin = "-----BEGIN PGP PRIVATE KEY BLOCK-----";
    const key = [begin, "Version: GnuPG v2", "", ...LINES].join("\n");

    expect(mask.text(`${key} `)).toBe("<private-key> ");
    expect(mask.text(`${key}\n-----END PGP PRIVATE KEY BLOCK-----.`)).toBe("<private-key>.");
  });

  it("a slash escaped as some JSON writers do does not end it", () => {
    const line = String.raw`MIIEvQIB\/DANBgkqh\/iG9w0BAQEFAASC`;

    expect(mask.text(`${BEGIN}\\n${line}\\n${line}`)).toBe("<private-key>");
  });

  describe.each([
    ["+ as .NET does", /\+/g, "\\u00", 1],
    ["+, / and = in small letters", /[+/=]/g, "\\u00", 0],
    ["+, / and = as code does", /[+/=]/g, "\\x", 0],
  ] as const)("signs of base64 written as codes: %s", (_name, signs, lead, isCapital) => {
    const codeOf = (sign: string): string => {
      const hex = sign.charCodeAt(0).toString(16);
      return `${lead}${isCapital === 1 ? hex.toUpperCase() : hex}`;
    };
    const written = (text: string, depth: number): string => {
      const inside = JSON.stringify(text).slice(1, -1).replace(signs, codeOf);
      return depth === 1 ? inside : written(inside, depth - 1);
    };
    const FULL = "MIIEvQ+BADANB/kqhkiG9w0+AQEFAASC+KcwggSjAgEAAoIBAQC7VJTUt9Us8cKj";
    const LAST = ["+a+b+c", "q/cEysNsg5+blK", "om9ezh4Bigwtd==", "+/+/+/+/+/+/+/=", "Zz+"];

    it.each([1, 2, 3, 4])("%i strings deep: no line of a key ends at one", async (depth) => {
      for (const last of LAST) {
        const text = written(`key: ${[BEGIN, FULL, `+${FULL}`, last].join("\n")} ok`, depth);

        expect(mask.text(text)).toBe("key: <private-key> ok");
        for (const size of [1, 7, 64]) expect(await streamed(text, size)).toBe(mask.text(text));
      }
    });

    it("cut anywhere, none of it is shown but the start of its first line", () => {
      const text = written([BEGIN, FULL, FULL].join("\n"), 1);
      const from = BEGIN.length + 40;
      for (let at = from; at <= text.length; at += 1)
        expect(mask.text(text.slice(0, at))).toMatch(/^<private-key>(?:\\[nux0-9a-fA-F]*)?$/);
    });
  });

  const codeOf = (sign: string): string => `\\u00${sign.charCodeAt(0).toString(16)}`;
  /** Writers of JSON, by the characters they write as codes besides what every one of them escapes. */
  const WRITERS: readonly (readonly [string, (json: string) => string])[] = [
    ["JSON.stringify", (json) => json],
    ["PHP", (json) => json.replaceAll("/", String.raw`\/`)],
    [
      ".NET",
      (json) =>
        json.replace(
          /[+<>&'`]/g,
          (sign) => `\\u00${sign.charCodeAt(0).toString(16).toUpperCase()}`,
        ),
    ],
    ["Gson", (json) => json.replace(/[=<>&']/g, codeOf)],
    ["one that codes every sign", (json) => json.replace(/[+/=]/g, codeOf)],
    [
      "one that codes line breaks too",
      (json) =>
        json.replaceAll(String.raw`\n`, String.raw`\u000a`).replaceAll("+", String.raw`\u002b`),
    ],
  ];

  it.each(WRITERS)(
    "random keys written by %s show what they show as plain text",
    async (_name, write) => {
      const next = seeded(1841);
      const base64 = (length: number): string =>
        Array.from({ length }, () => BASE64.charAt(next(BASE64.length))).join("");
      for (let index = 0; index < 60; index += 1) {
        const depth = 1 + next(4);
        const last = `${base64(4 + next(58))}${["", "=", "=="][next(3)] ?? ""}`;
        const body = [base64(64), base64(64), base64(64), last].join("\n");
        const end = next(4) === 0 ? `\n${END}` : "";
        const plain = `key: ${BEGIN}\n${body}${end}${next(2) === 0 ? " ok" : ""}`;
        let text = plain;
        for (let level = 0; level < depth; level += 1) text = write(JSON.stringify(text));
        const masked = mask.text(text);
        let read: unknown = masked;
        for (let level = 0; level < depth; level += 1) read = JSON.parse(String(read));

        expect(read).toBe(mask.text(plain));
        expect(await streamed(text, 1 + next(70))).toBe(masked);
      }
    },
  );

  it("a short word with a coded sign after it is no line of it", () => {
    const key = [BEGIN, ...LINES.slice(0, 2)].join("\n");

    expect(mask.text(`${key}\n\n a \\u003d\\u003d b \\u002b\\u002b\\u002b`)).toBe(
      "<private-key>\n\n a \\u003d\\u003d b \\u002b\\u002b\\u002b",
    );
  });

  it("before another block: each is masked", () => {
    const text = `${[BEGIN, ...LINES].join("\n")}\n${[BEGIN, ...LINES, END].join("\n")}`;

    expect(mask.text(text)).toBe("<private-key>\n<private-key>");
  });
});

describe("a key still being said", () => {
  it("begins at its BEGIN line until its END line, or until no line of a key came for the reach of one", () => {
    const words = "a comment before the key ";
    const key = [BEGIN, ...LINES].join("\n");

    expect(openPrivateKeyAt(`Key: ${BEGIN}`)).toBe(5);
    expect(openPrivateKeyAt(`Key: ${BEGIN}\n${words}`)).toBe(5);
    expect(openPrivateKeyAt(`Key: ${BEGIN}\n${words.repeat(60)}`)).toBe(-1);
    expect(openPrivateKeyAt(`Key: ${key}\n${words.repeat(30)}`)).toBe(5);
    expect(openPrivateKeyAt(`Key: ${key}\n${words.repeat(60)}`)).toBe(-1);
    // a line of a key that began within reach and is still being said
    expect(openPrivateKeyAt(`Key: ${BEGIN}${" ".repeat(1000)}${"A".repeat(500)}`)).toBe(5);
    expect(openPrivateKeyAt(`Key: ${key}\n${END} ok`)).toBe(-1);
    expect(openPrivateKeyAt("Key: -----BEGIN RSA PRI")).toBe(5);
    expect(openPrivateKeyAt("Key: -----BEGIN CERTIFICATE-----\nMIIE")).toBe(-1);
  });
});
