/**
 * Review 0.1.4 (PR 1774, C1): a private key cut short is masked as far as the text looks like a key, in every way its lines are written;
 * a BEGIN line that ordinary text only names hides nothing after it and refuses nothing.
 */
import { describe, expect, it } from "vitest";
import { PiiKind, type PiiRule } from "../../src/index.js";
import { SystemMessage } from "../../src/langchain-adapter/messages.js";
import { openPrivateKeyAt } from "../../src/pii/detectors/private-key.js";
import { maskForModel } from "../../src/pii/model-boundary.js";
import { observabilityMaskOf } from "../../src/pii/observability-mask.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { runtimePolicyOf } from "../../src/pii/runtime-policy.js";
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

const BEGIN = "-----BEGIN PRIVATE KEY-----";
const END = "-----END PRIVATE KEY-----";
const LINES = [
  "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC",
  "BKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj",
  "MzEfYyjiWA4R4",
];

/** `text` said five characters at a time. */
async function streamed(text: string): Promise<string> {
  const out: string[] = [];
  const masker = new StreamObservabilityMasker(mask, (delta) => out.push(delta), false);
  for (let at = 0; at < text.length; at += 5) masker.push(text.slice(at, at + 5));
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
    ["beside a certificate", `${BEGIN}\n-----BEGIN CERTIFICATE-----\nis another thing`],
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

describe("a key cut short", () => {
  const RSA = "-----BEGIN RSA PRIVATE KEY-----";
  const ENCRYPTED = ["Proc-Type: 4,ENCRYPTED", "DEK-Info: AES-128-CBC,0A1B2C3D4E5F6071", ""];
  const cut = (begin: string, lines: readonly string[], lineBreak: string): string =>
    [begin, ...lines].join(lineBreak);

  it.each([
    ["LF", "\n"],
    ["CRLF", "\r\n"],
    ["a JSON escape", String.raw`\n`],
    ["a JSON escape of CRLF", String.raw`\r\n`],
    ["an escape inside an escape", String.raw`\\n`],
    ["a unicode escape", String.raw`\u000a`],
    ["an indent", "\n    "],
    ["a quote mark of an e-mail", "\n> "],
    ["strings of code", `" +\n  "`],
    ["one line with spaces", " "],
  ])("between lines %s: masked whole, the words after it kept", async (_name, lineBreak) => {
    const text = `The key: ${cut(BEGIN, LINES.slice(0, 2), lineBreak)} is what I have.`;

    expect(mask.text(text)).toBe("The key: <private-key> is what I have.");
    expect(await streamed(text)).toBe("The key: <private-key> is what I have.");
  });

  it("its last line, shorter than the others, is masked with it", () => {
    expect(mask.text(cut(BEGIN, [...LINES, "", "[truncated] by the tool"], "\n"))).toBe(
      "<private-key>\n\n[truncated] by the tool",
    );
  });

  it.each(["\n", "\r\n", String.raw`\n`])(
    "an encrypted PEM's header lines (%j) are part of it",
    (lineBreak) => {
      expect(mask.text(cut(RSA, [...ENCRYPTED, ...LINES], lineBreak))).toBe("<private-key>");
      expect(mask.text(cut(RSA, ENCRYPTED.slice(0, 2), lineBreak))).toBe("<private-key>");
    },
  );

  it("a PGP key's block too, with its own header lines", () => {
    const begin = "-----BEGIN PGP PRIVATE KEY BLOCK-----";
    const key = cut(begin, ["Version: GnuPG v2", "", ...LINES], "\n");

    expect(mask.text(`${key} `)).toBe("<private-key> ");
    expect(mask.text(`${key}\n-----END PGP PRIVATE KEY BLOCK-----.`)).toBe("<private-key>.");
  });

  it("a slash escaped as some JSON writers do does not end it", () => {
    const line = String.raw`MIIEvQIB\/DANBgkqh\/iG9w0BAQEFAASC`;

    expect(mask.text(`${BEGIN}\\n${line}\\n${line}`)).toBe("<private-key>");
  });

  it("before another block: each is masked", () => {
    const text = `${cut(BEGIN, LINES.slice(0, 2), "\n")}\n${cut(BEGIN, [...LINES, END], "\n")}`;

    expect(mask.text(text)).toBe("<private-key>\n<private-key>");
  });
});

describe("a key still being said", () => {
  it("begins at its BEGIN line until its END line, or a comment longer than the cap", () => {
    const words = "a comment before the key ";

    expect(openPrivateKeyAt(`Key: ${BEGIN}`)).toBe(5);
    expect(openPrivateKeyAt(`Key: ${BEGIN}\n${words}`)).toBe(5);
    expect(openPrivateKeyAt(`Key: ${BEGIN}\n${words.repeat(60)}`)).toBe(-1);
    expect(openPrivateKeyAt(`Key: ${[BEGIN, ...LINES, END].join("\n")} ok`)).toBe(-1);
    expect(openPrivateKeyAt("Key: -----BEGIN RSA PRI")).toBe(5);
    expect(openPrivateKeyAt("Key: -----BEGIN CERTIFICATE-----\nMIIE")).toBe(-1);
  });

  it("with a comment between the BEGIN line and the key: no line of it is shown", async () => {
    const text = `${BEGIN}\n# generated for the test server, do not share\n${LINES.join("\n")}\n${END} done`;

    expect(await streamed(text)).toBe("<private-key> done");
  });
});

it("many BEGIN lines with no key are read in one pass", () => {
  const text = `${BEGIN}\n`.repeat(6000);
  const started = performance.now();

  expect(mask.text(text)).toBe(text);
  expect(openPrivateKeyAt(text)).toBeGreaterThanOrEqual(0);
  expect(performance.now() - started).toBeLessThan(2000);
});
