/**
 * Review 0.1.4, R3: a value known by what it is — a `sensitive` one, one a detection model names — is found in a text however JSON writes
 * it: a line break, a quote, a backslash, an accented letter as escapes, once or in JSON inside JSON.
 */
import { describe, expect, it } from "vitest";
import { PiiAction, PiiKind, type MaskingPiiAction, type PiiRule } from "../../src/index.js";
import { PiiError } from "../../src/core/error-families/limit-errors.js";
import { ToolMessage } from "../../src/langchain-adapter/messages.js";
import { modelDetectionOf } from "../../src/pii/detectors/model.js";
import { maskForModel } from "../../src/pii/model-boundary.js";
import { observabilityMaskOf } from "../../src/pii/observability-mask.js";
import { PiiPolicySet } from "../../src/pii/policy-set.js";
import { runtimePolicyOf } from "../../src/pii/runtime-policy.js";
import { StreamObservabilityMasker } from "../../src/run/stream/stream-observability-masker.js";
import { unitChatSettings } from "../../src/testing/units/unit-models.js";
import { fakeChatFactory } from "../helpers.js";

const VALUES = [
  "12 Main St\nApt 4, Haifa",
  'Robert "Bob" Smith',
  '"Bob"',
  "C:\\users\\new\\bob",
  "José García",
  "tab\there \u{1f600}\\",
  "Dana Levi",
];

const ascii = (json: string): string =>
  json.replace(
    /[\u0080-\uffff]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
const json = (text: string): string => JSON.stringify({ note: text });
const quoteless = (text: string): string => json(text).replaceAll('\\"', String.raw`\u0022`);

/** How a text may be written: as it stands, and as JSON of every sort, one to four strings deep. */
const FORMS: readonly (readonly [string, (text: string) => string])[] = [
  ["plain", (text) => text],
  ["JSON", json],
  ["ASCII JSON", (text) => ascii(json(text))],
  ["quotes as codes", quoteless],
  ["slashes escaped", (text) => json(text).replaceAll("/", String.raw`\/`)],
  ["JSON in JSON", (text) => json(json(text))],
  ["ASCII JSON in JSON", (text) => ascii(json(ascii(json(text))))],
  ["three deep", (text) => json(json(json(text)))],
  ["four deep", (text) => json(json(json(json(text))))],
];

/** The note a text of `FORMS` holds, read as JSON until it is no JSON. */
function readBack(text: string): string {
  if (!text.startsWith("{")) return text;
  return readBack((JSON.parse(text) as { note: string }).note);
}

const setOf = (value: string, action: MaskingPiiAction): PiiPolicySet =>
  new PiiPolicySet([], "field-key", [{ label: "customer", value, action }]);
const sent = async (set: PiiPolicySet, content: string) => {
  const request = await maskForModel(set, [new ToolMessage({ tool_call_id: "1", content })], {});
  return { ...request, text: request.messages[0]?.text ?? "" };
};

describe.each(FORMS)("a sensitive value in a text written as %s", (_name, form) => {
  const around = (value: string): string => form(`It is ${value} / here.`);

  it("is its placeholder for the model and the log, the text around it as it was", async () => {
    for (const value of VALUES) {
      const set = setOf(value, PiiAction.mask());
      const shown = around("<customer>");
      expect((await sent(set, around(value))).text).toBe(shown);
      expect(observabilityMaskOf(set).text(around(value))).toBe(shown);
    }
  });

  it("is one token everywhere, which stands for the value itself", async () => {
    for (const value of VALUES) {
      const set = setOf(value, PiiAction.tokenize());
      const plain = await sent(set, value);
      const written = await sent(set, around(value));
      expect(written.text).toBe(around(plain.text));
      expect(written.tokens).toEqual({ [plain.text]: value });
    }
  });

  it("shown in part is written as the text is, so JSON stays JSON", async () => {
    const value = 'Robert "Bob" Smi\nth"';
    const { text } = await sent(setOf(value, PiiAction.mask({ keepLast: 3 })), around(value));
    expect(readBack(text)).toBe('It is •••• th" / here.');
  });

  it.each([1, 3, 17])("in a stream of %i characters a time shows no part of it", async (size) => {
    for (const value of VALUES) {
      const mask = observabilityMaskOf(setOf(value, PiiAction.mask()));
      const text = `${"Some words before. ".repeat(12)}${around(value)}${" And after.".repeat(20)}`;
      const out: string[] = [];
      const masker = new StreamObservabilityMasker(mask, (delta) => out.push(delta), false);
      for (let at = 0; at < text.length; at += size) masker.push(text.slice(at, at + size));
      await masker.end();
      expect(out.join("")).toBe(mask.text(text));
      expect(out.join("")).toContain("<customer>");
    }
  });
});

it("a stream cut at any character holds back a value said in part, a half escape too", () => {
  for (const value of VALUES)
    for (const [, form] of FORMS) {
      const mask = observabilityMaskOf(setOf(value, PiiAction.mask()));
      const text = form(value);
      const shown = mask.text(text);
      const start = shown.indexOf("<customer>");
      const end = text.length - (shown.length - start - "<customer>".length);
      for (let at = start + 1; at < end; at += 1)
        expect(mask.openAt?.(text.slice(0, at))).toBeLessThanOrEqual(start);
    }
});

it("what the documentation says is not found: a card after a group of four digits; a value known by itself has no such limits", () => {
  const cards = new PiiPolicySet(
    [
      runtimePolicyOf({
        meta: { name: "card-pii-policy", rules: [PiiKind.CardNumber.mask()], deps: [] },
        instance: {},
        key: "k",
      }),
    ],
    "field-key",
  );
  expect(cards.maskNow("Exp 2027 4111 1111 1111 1111")).toBe("Exp 2027 4111 1111 1111 1111");
  expect(cards.maskNow("Exp 2027, card 4111 1111 1111 1111")).toBe("Exp 2027, card <card-number>");
  const known = setOf("4111 1111 1111 1111", PiiAction.mask());
  expect(known.maskNow(String.raw`Exp 2027 4111 1111 1111 1111`)).toBe("Exp 2027 <customer>");
  const lines = setOf("12 Main St\nApt 4", PiiAction.mask());
  expect(lines.maskNow(String.raw`at 12 Main St\u005cnApt 4.`)).toBe("at <customer>.");
});

it("a text of backslashes alone is read in a few passes", () => {
  const set = setOf("Dana Levi", PiiAction.mask());
  const mask = observabilityMaskOf(set);
  const text = "\\".repeat(200_001);
  expect(mask.text(text)).toBe(text);
  expect(mask.openAt?.(text)).toBeLessThan(text.length);
});

describe("a value the detection model names as it reads it", () => {
  const settings = unitChatSettings("acme/detector");
  const policyOf = (named: string, rule: PiiRule) => {
    const answer = JSON.stringify({ found: [{ kind: "street-address", text: named }] });
    return new PiiPolicySet(
      [
        runtimePolicyOf({
          meta: { name: "names-pii-policy", rules: [rule], deps: [] },
          instance: {},
          key: "k",
          detection: modelDetectionOf("names-pii-policy", {
            model: fakeChatFactory({ [settings.model]: [answer] })(settings),
            settings,
          }),
        }),
      ],
      "field-key",
    );
  };
  const VALUE = '12 "Main" St\nApt é';

  it.each(FORMS)("is masked in a text written as %s", async (_name, form) => {
    const set = policyOf(VALUE, PiiKind.StreetAddress.mask());
    expect((await sent(set, form(`Home: ${VALUE}.`))).text).toBe(form("Home: <street-address>."));
  });

  it.each(FORMS)(
    "refuses the call under a block rule in a text written as %s",
    async (_name, form) => {
      const set = policyOf(VALUE, PiiKind.StreetAddress.block());
      expect((await sent(set, form(`Home: ${VALUE}.`))).blocked).toHaveLength(1);
    },
  );

  it.each([
    ["in other letters", VALUE.toUpperCase()],
    ["on one line", VALUE.replace("\n", "  ")],
    ["with whitespace around it", ` ${VALUE}\n`],
    ["with its escapes", JSON.stringify(VALUE).slice(1, -1)],
  ])("%s: masked all the same", async (_name, named) => {
    const set = policyOf(named, PiiKind.StreetAddress.mask());
    for (const [, form] of FORMS) {
      const again = policyOf(named, PiiKind.StreetAddress.mask());
      expect((await sent(again, form(`Home: ${VALUE}.`))).text).toBe(
        form("Home: <street-address>."),
      );
    }
    expect((await sent(set, VALUE)).text).toContain("<street-address>");
  });

  it("that the text does not hold refuses the call: the error tells the policy and the spend, not the value", async () => {
    const error: unknown = await sent(
      policyOf("7 Elm Road", PiiKind.StreetAddress.mask()),
      "Home: 12 Main St",
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PiiError.DetectionFailed);
    const { message, usage } = error as PiiError.DetectionFailed;
    expect(message).toContain("names-pii-policy");
    expect(message).not.toContain("Elm");
    // asked once more: `detection-second-ask`
    expect(usage).toHaveLength(2);
  });
});

/** Serializers that write characters of an address or a phone number as codes: ASP.NET's `+`, a cautious one's `@`, `.` and `-`. */
const ENCODERS: readonly (readonly [string, (text: string) => string])[] = [
  ["\\u002B", (text) => text.replaceAll("+", String.raw`\u002B`)],
  ["\\u002b", (text) => text.replaceAll("+", String.raw`\u002b`)],
  ["\\x2B", (text) => text.replaceAll("+", String.raw`\x2B`)],
  [
    "every sign",
    (text) => text.replace(/[+@.()-]/g, (char) => `\\u00${char.charCodeAt(0).toString(16)}`),
  ],
];
const again = (text: string): string => text.replaceAll("\\", "\\\\");

describe.each(ENCODERS)(
  "an address and a phone number whose signs are written as %s",
  (_name, encoded) => {
    const policyWith = (...rules: [PiiRule, ...PiiRule[]]): PiiPolicySet =>
      new PiiPolicySet(
        [
          runtimePolicyOf({
            meta: { name: "contact-pii-policy", rules, deps: [] },
            instance: {},
            key: "k",
          }),
        ],
        "field-key",
      );
    const set = policyWith(PiiKind.Email.mask(), PiiKind.Phone.mask());
    const ADDRESS = "victor+news@mail.example.com";
    const PHONE = "+1 (415) 555-2671";
    const DEPTHS = [
      encoded,
      (text: string) => again(encoded(text)),
      (text: string) => again(again(encoded(text))),
    ];

    it("are masked whole, once and more times encoded", () => {
      for (const form of DEPTHS)
        expect(set.maskNow(`{"to":"${form(ADDRESS)}","tel":"${form(PHONE)}"}`)).toBe(
          '{"to":"<email>","tel":"<phone>"}',
        );
    });

    it("have the token of the plain spelling, which stands for the value itself", async () => {
      const tokens = policyWith(PiiKind.Email.tokenize(), PiiKind.Phone.tokenize());
      const plain = await sent(tokens, `${ADDRESS} ${PHONE}`);
      for (const form of DEPTHS) {
        const written = await sent(tokens, `${form(ADDRESS)} ${form(PHONE)}`);
        expect(written.text).toBe(plain.text);
        expect(written.tokens).toEqual(plain.tokens);
      }
    });

    it.each([1, 2, 5, 23])("in a stream of %i characters a time show no part", async (size) => {
      const mask = observabilityMaskOf(set);
      for (const form of DEPTHS) {
        const text = `${"Some words before. ".repeat(8)}${form(ADDRESS)} or ${form(PHONE)}.${" And after.".repeat(20)}`;
        const out: string[] = [];
        const masker = new StreamObservabilityMasker(mask, (delta) => out.push(delta), false);
        for (let at = 0; at < text.length; at += size) masker.push(text.slice(at, at + size));
        await masker.end();
        expect(out.join("")).toBe(mask.text(text));
        expect(out.join("")).toContain("before. <email> or <phone>. And");
      }
    });
  },
);

it("an escape that makes no address or phone number is left as it stands", () => {
  const mask = observabilityMaskOf(setOf("Dana Levi", PiiAction.mask()));
  for (const text of [
    String.raw`1\u002B1 is 2, C\u002B\u002B, a\u0040b`,
    String.raw`path C:\u002Bfile`,
  ])
    expect(mask.text(text)).toBe(text);
});
