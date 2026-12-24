/**
 * Review 0.1.4 (B1): a value of every built-in kind is found right after every way a text writes a character as an escape — in JSON, in
 * JSON inside JSON, in code —, in whole text and in the stream, and the text around it stays as it was.
 */
import { describe, expect, it } from "vitest";
import { PiiKind, type PiiRule } from "../../src/index.js";
import { ToolMessage } from "../../src/langchain-adapter/messages.js";
import { SPACE } from "../../src/pii/detectors/boundary.js";
import { FORMAT_DETECTORS } from "../../src/pii/detectors/formats.js";
import { maskForModel } from "../../src/pii/model-boundary.js";
import { observabilityMaskOf } from "../../src/pii/observability-mask.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { runtimePolicyOf } from "../../src/pii/runtime-policy.js";
import { StreamObservabilityMasker } from "../../src/run/stream/stream-observability-masker.js";

const setOf = (...rules: [PiiRule, ...PiiRule[]]): PiiPolicySet =>
  new PiiPolicySet(
    [
      runtimePolicyOf({
        meta: { name: "format-pii-policy", rules, deps: [] },
        instance: {},
        key: "k",
      }),
    ],
    "field-key",
  );
const maskOf = (...kinds: [PiiKind, ...PiiKind[]]) =>
  observabilityMaskOf(setOf(...(kinds.map((kind) => kind.mask()) as [PiiRule])));

async function streamed(mask: ReturnType<typeof maskOf>, text: string, size: number) {
  const out: string[] = [];
  const masker = new StreamObservabilityMasker(mask, (delta) => out.push(delta), false);
  for (let at = 0; at < text.length; at += size) masker.push(text.slice(at, at + size));
  await masker.end();
  return out.join("");
}

/** A value of every kind with a format; what is said before it is not part of it. */
const VALUES: ReadonlyMap<PiiKind, readonly [string, string]> = new Map([
  [PiiKind.Email, ["", "alice.wonder@example.com"]],
  [PiiKind.UsSsn, ["", "123-45-6789"]],
  [PiiKind.UsItin, ["", "912-70-1234"]],
  [PiiKind.UkNino, ["", "AB 12 34 56 C"]],
  [PiiKind.IsraeliId, ["", "123456782"]],
  [PiiKind.CardNumber, ["", "4111 1111 1111 1111"]],
  [PiiKind.Iban, ["", "GB82WEST12345698765432"]],
  [PiiKind.SwiftBic, ["", "DEUTDEFF500"]],
  [PiiKind.UsEin, ["", "12-3456789"]],
  [PiiKind.IpAddress, ["", "192.168.100.200"]],
  [PiiKind.MacAddress, ["", "00:1A:2B:3C:4D:5E"]],
  [PiiKind.GeoCoordinates, ["", "32.085300, 34.781768"]],
  [PiiKind.Phone, ["", "+1 (415) 555-2671"]],
  [PiiKind.PostalCode, ["", "SW1A 1AA"]],
  [PiiKind.ApiKey, ["", "AKIAIOSFODNN7EXAMPLE"]],
  [PiiKind.Jwt, ["", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl"]],
  [
    PiiKind.PrivateKey,
    ["", "-----BEGIN PRIVATE KEY-----MIIEvQIBADANBgkqhkiG9w0-----END PRIVATE KEY-----"],
  ],
  [PiiKind.Password, ["password: ", "hunter2"]],
]);
const CASES = [...VALUES].map(([kind, [name, value]]) => [kind.id, kind, name, value] as const);

/** The ways a character before a value is written, the plain ones first. */
const BEFORE = [
  " ",
  "\n",
  '"',
  ...[
    "n",
    "r",
    "t",
    "b",
    "f",
    '"',
    "/",
    "\\",
    "u000a",
    "u000A",
    "u00e9",
    "u2028",
    "x0a",
    "r\\n",
  ].flatMap((escape) => [`\\${escape}`, `\\\\${escape}`, `\\\\\\${escape}`]),
];

it("a value of every kind that has a format is tested here", () => {
  expect(new Set(VALUES.keys())).toEqual(new Set(FORMAT_DETECTORS.map(({ kind }) => kind)));
});

describe.each(CASES)("%s", (label, kind, name, value) => {
  const shown = `${name}<${label}>`;

  it("is found after every escape, nothing around it changed", async () => {
    const mask = maskOf(kind);
    for (const before of BEFORE) {
      const text = `The text says:${before}${name}${value} and goes on.`;
      const masked = `The text says:${before}${shown} and goes on.`;
      expect(mask.text(text)).toBe(masked);
      for (const size of [1, 7]) {
        const more = " And one more plain sentence.".repeat(8);
        expect(await streamed(mask, text + more, size)).toBe(masked + more);
      }
    }
  });

  it("is found in JSON, once and twice encoded, before and after a line break", () => {
    const mask = maskOf(kind);
    const once = JSON.stringify({ note: `First\n${name}${value} \n\tlast "word"` });
    for (const text of [once, JSON.stringify({ result: once })]) {
      expect(mask.text(text)).toBe(text.replace(value, `<${label}>`));
      expect(() => JSON.parse(mask.text(text)) as unknown).not.toThrow();
    }
  });

  it("is found between the underscores of markdown", () => {
    const mask = maskOf(kind);
    for (const line of ["_", "__", "___"]) {
      // an address may begin with an underscore: it is masked with it
      const kept = kind === PiiKind.Email ? "" : line;
      expect(mask.text(`It is ${line}${name}${value} ${line}.`)).toBe(
        `It is ${kept}${shown} ${line}.`,
      );
    }
  });
});

describe("what an escape does not make a value", () => {
  it("a word's own letters: no value begins inside one", () => {
    const mask = maskOf(PiiKind.UsSsn, PiiKind.Phone, PiiKind.IsraeliId);
    for (const text of ["run123-45-6789", "order_123456782", "exec_1234567890", "123456782_x"])
      expect(mask.text(text)).toBe(text);
  });

  it("an address after an escape keeps the escape", () => {
    const mask = maskOf(PiiKind.Email);
    expect(mask.text(String.raw`to:\nnina@example.com\tx`)).toBe(String.raw`to:\n<email>\tx`);
    expect(mask.text(String.raw`to:\u000anina@example.com`)).toBe(String.raw`to:\u000a<email>`);
  });

  it("values set off by underscores that touch them", () => {
    const mask = maskOf(PiiKind.CardNumber, PiiKind.Phone);
    expect(mask.text("Your card is _4111 1111 1111 1111_.")).toBe("Your card is _<card-number>_.");
    expect(mask.text(String.raw`Card:\n__4111111111111111__`)).toBe(
      String.raw`Card:\n__<card-number>__`,
    );
  });

  it("a password's name after an escape, its gap written as escapes", () => {
    const mask = maskOf(PiiKind.Password);
    expect(mask.text(String.raw`a\npassword:\n hunter2 ok`)).toBe(
      String.raw`a\npassword:\n <password> ok`,
    );
  });
});

it("a password after its name said twice is found", () => {
  const mask = maskOf(PiiKind.Password);
  expect(mask.text("password : password : hunter2 ok")).toBe("password : password : <password> ok");
  expect(mask.text("pwd=password")).toBe("pwd=<password>");
});

describe("coordinates on two lines, or with another gap written as an escape", () => {
  const [latitude, longitude] = ["-32.085300", "-134.781768"];
  const GAPS = [
    "\n",
    "\r\n",
    "\t \t",
    "\\n",
    "\\\\r\\\\n",
    " \\t",
    "\\u000a",
    "\\\\u0020",
    "\\u0009",
    "\\x09",
    "\\u00a0",
  ];

  it("are found whole, in a text and in the stream", async () => {
    const mask = maskOf(PiiKind.GeoCoordinates);
    const more = " And one more plain sentence.".repeat(8);
    for (const gap of GAPS) {
      const text = `At ${latitude},${gap}${longitude} now.${more}`;
      expect(mask.text(text)).toBe(`At <geo-coordinates> now.${more}`);
      for (const size of [1, 7]) expect(await streamed(mask, text, size)).toBe(mask.text(text));
    }
  });

  it("are refused by a block rule in JSON, once and twice encoded", async () => {
    const set = setOf(PiiKind.GeoCoordinates.block());
    const once = JSON.stringify({ at: `${latitude},\n${longitude}` });
    for (const content of [once, JSON.stringify({ result: once })]) {
      const message = new ToolMessage({ tool_call_id: "1", content });
      expect((await maskForModel(set, [message], {})).blocked).toHaveLength(1);
    }
  });

  it("are no coordinates past the poles or the date line", () => {
    const mask = maskOf(PiiKind.GeoCoordinates);
    for (const pair of ["91.085300", "32.085300"].map((north) => `${north},\\n181.781768`))
      expect(mask.text(`At ${pair} now`)).toBe(`At ${pair} now`);
    expect(mask.text("At 91.085300,\\n34.781768 now")).toBe("At 91.085300,\\n34.781768 now");
  });

  it("no other check reads a value with an escape inside: a quoted password's asks only whether there is a value", () => {
    const checked = FORMAT_DETECTORS.filter(
      ({ isValid, pattern }) => isValid !== undefined && pattern.source.includes(SPACE),
    );
    expect(checked.map(({ kind }) => kind)).toEqual([PiiKind.GeoCoordinates, PiiKind.Password]);
    expect(
      [String.raw`\n`, String.raw`\"`, ""].map((value) => checked[1]?.isValid?.(value)),
    ).toEqual([true, true, false]);
  });
});

describe("a tool's result written as JSON, at the model boundary", () => {
  const kinds = [PiiKind.UsSsn, PiiKind.CardNumber, PiiKind.Iban, PiiKind.ApiKey] as const;
  const values = kinds.map((kind) => VALUES.get(kind)?.[1] ?? "");
  const content = JSON.stringify({ document: `Customer record\n${values.join("\n")}` });
  const message = new ToolMessage({ tool_call_id: "1", content });

  it("holds no value in clear", async () => {
    const set = setOf(...(kinds.map((kind) => kind.mask()) as [PiiRule]));
    const { messages } = await maskForModel(set, [message], {});
    const sent = JSON.stringify(messages[0]?.content);
    expect(sent).toContain("Customer record");
    expect(values.filter((value) => sent.includes(value))).toEqual([]);
  });

  it("is refused by a block rule", async () => {
    for (const kind of kinds) {
      const { blocked } = await maskForModel(setOf(kind.block()), [message], {});
      expect(blocked).toHaveLength(1);
    }
  });
});
