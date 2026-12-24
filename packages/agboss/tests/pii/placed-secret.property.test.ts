/**
 * #1763 — a sensitive field is hidden wherever it stands: a value with the field at a random depth, among random other
 * fields, below lists, map fields and JSON texts, never shows it in a kept A2A call, a kept outbound call or an
 * operator's read, whatever class the value looks like.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { keptCallOf, operatorCallOf } from "../../src/app/outbound-call-masks.js";
import type { TreeDeps } from "../../src/app/record-masks.js";
import { List, Nested, Text } from "../../src/dto/index.js";
import { maskedOwnRecords } from "../../src/flow/runtime/child-own.js";
import type { ScopeValueRecord } from "../../src/flow/runtime/records.js";
import { checkedActionValue } from "../../src/flow/runtime/runners/action.js";
import type { OutboundCallRecord } from "../../src/infrastructure/outbound-call-record.js";
import { OutboundCallStatus } from "../../src/infrastructure/outbound-call-status.js";
import { maskedA2ACallOf } from "../../src/pii/a2a-call-mask.js";
import { PiiAction } from "../../src/pii/index.js";
import { rememberPeerDtos } from "../../src/pii/record-dtos.js";
import { asFixture } from "../helpers/as-fixture.js";
import { placedSecretOf } from "./support/placed-secret.js";

const CARD = "4111-1111-1111-1111";

/** Declared beside the peer's: a non-ASCII, an unusual and a common name, and a name the contract masks in another way. */
class NamesDto {
  @Text({ prompt: "a number", sensitive: PiiAction.mask() })
  номерКарты!: string;

  @Text({ prompt: "a number", sensitive: PiiAction.mask() })
  "card-no"!: string;

  @Text({ prompt: "the card", sensitive: PiiAction.mask({ keepLast: 4 }) })
  shared!: string;
}
class OtherNamesDto {
  @Text({ prompt: "the card", sensitive: PiiAction.mask({ keepLast: 12 }) })
  shared!: string;
}

class PlainLineDto {
  @Text({ prompt: "a note" })
  note!: string;
}

class AskDto {
  @Text({ prompt: "what to charge" })
  text!: string;

  @Text({ prompt: "the card", sensitive: PiiAction.mask() })
  cardNumber!: string;

  @Nested(PlainLineDto, { prompt: "a line", optional: true })
  line?: PlainLineDto;

  @List(PlainLineDto, { prompt: "lines", optional: true })
  lines?: PlainLineDto[];
}

const graph = {
  type: Object,
  nodes: new Map(),
  dtos: new Map([NamesDto, OtherNamesDto].map((dto) => [dto.name, dto])),
};
rememberPeerDtos(graph, [{ agent: "desk-agent", input: AskDto, output: PlainLineDto }]);
const deps = asFixture<TreeDeps>({ config: { name: "desk-workflow" }, graph });

const outbound = (parts: Partial<OutboundCallRecord>): OutboundCallRecord =>
  asFixture<OutboundCallRecord>({
    name: "charge",
    workflow: "desk-workflow",
    target: "payments",
    status: OutboundCallStatus.Failed,
    failure: { name: "PaymentError", code: "refused", message: `no such ${CARD}` },
    ...parts,
  });

const DECLARED = { text: "hi", note: "x" };
const placed = placedSecretOf("cardNumber", CARD, DECLARED);

const shownOf = async (value: unknown): Promise<string> => {
  const a2a = maskedA2ACallOf(
    deps,
    "default",
  )({
    agent: "desk-agent",
    input: value,
    output: value,
    error: { name: "E", code: "E", lineage: ["E"], message: `no such ${CARD}` },
  });
  const json = JSON.stringify(value);
  const plain = outbound({ request: json, result: json });
  const message = outbound({
    name: "a2a.desk-agent.charge",
    target: "desk-agent",
    request: JSON.stringify({ parts: JSON.stringify([{ data: value }]), more: value }),
    result: JSON.stringify({ message: JSON.stringify({ parts: [{ data: value }] }), more: value }),
  });
  const kept = [plain, message].map(keptCallOf([deps]));
  const read = await Promise.all([plain, message].map(operatorCallOf([deps])));
  return JSON.stringify([a2a, kept, read]);
};

describe("#1763: a sensitive field at any depth", () => {
  it.each([
    ["the top", { ...DECLARED, cardNumber: CARD, more: 1 }],
    ["a nested DTO", { text: "hi", cardNumber: "x", line: { note: "x", cardNumber: CARD } }],
    ["an element of a DTO list", { lines: [{ note: "x" }, { note: "x", cardNumber: CARD }] }],
    ["one variant of a union", { variant: "PlainLineDto", value: { note: "x", cardNumber: CARD } }],
    ["a map field", { byId: { "7": { cardNumber: CARD } } }],
    ["a JSON text", { payload: JSON.stringify({ cardNumber: CARD }) }],
    [
      "a JSON text of a JSON text",
      { payload: JSON.stringify(JSON.stringify({ cardNumber: CARD })) },
    ],
    ["a JSON text after a prefix", { payload: `Result: {"cardNumber":"${CARD}"}` }],
    [
      "a prefixed JSON text of a JSON text",
      { payload: `Result: ${JSON.stringify(JSON.stringify({ cardNumber: CARD }))}` },
    ],
    ["a cut text with an escaped key", { payload: `{"\\u0063ardNumber":"${CARD}` }],
    ["a cut text with a key escaped twice", { payload: `"{\\"\\\\u0063ardNumber\\":\\"${CARD}` }],
    ["a text with single quotes", { payload: `{'cardNumber': '${CARD}'}` }],
    ["a text with no quotes", { payload: `cardNumber=${CARD}` }],
    ["a non-ASCII field", { номерКарты: CARD }],
    ["a prefixed non-ASCII key", { payload: `Result: {"номерКарты":"${CARD}"}` }],
    ["a cut hyphenated key", { payload: `{"card-no":"${CARD}` }],
    ["a cut JSON text", { payload: `{"a":{"cardNumber":"${CARD}` }],
  ])("in %s: hidden in every read", async (_, value) => {
    expect(await shownOf(value)).not.toContain(CARD);
  });

  it.each([
    ["an ASCII name", placed],
    ["a non-ASCII name", placedSecretOf("номерКарты", CARD, DECLARED)],
    ["a hyphenated name", placedSecretOf("card-no", CARD, DECLARED)],
  ])("at a random depth among random fields, by %s: hidden in every read", async (_, values) => {
    await fc.assert(
      fc.asyncProperty(values, async (value) => {
        expect(JSON.stringify(value)).toContain(CARD);
        expect(await shownOf(value)).not.toContain(CARD);
      }),
      { numRuns: 300 },
    );
  });

  it("in what an action returns: its check keeps only declared fields at every depth, so the scope shows none", () => {
    fc.assert(
      fc.property(placed, placed, (one, two) => {
        const returned = {
          text: "hi",
          cardNumber: CARD,
          line: { ...one, note: "x" },
          lines: [{ note: "y" }, { ...two, note: "z" }],
        };
        const { value } = checkedActionValue("charge-action", AskDto, returned);
        const { scope } = maskedOwnRecords(
          deps,
          { scope: [asFixture<ScopeValueRecord>({ value })] },
          "default",
        );
        expect(scope.map((entry) => entry.value)).toEqual([
          {
            text: "hi",
            cardNumber: "<card-number>",
            line: { note: "x" },
            lines: [{ note: "y" }, { note: "z" }],
          },
        ]);
      }),
      { numRuns: 200 },
    );
  });

  it("two DTOs that mask one name in different parts: the name is masked whole", async () => {
    const shown = await shownOf({ shared: CARD });

    expect(shown).toContain("<shared>");
    expect(shown).not.toContain("1111");
  });

  it("JSON texts one inside the other past what is read: hidden whole by the name in them", async () => {
    let text = JSON.stringify({ cardNumber: CARD });
    for (let times = 0; times < 10; times += 1) text = JSON.stringify(text);

    expect(await shownOf({ payload: text })).not.toContain(CARD);
  });

  it("a text with none of the names in it stays as it is written, a JSON one too", async () => {
    const texts = [
      "charged 10 USD for order 42",
      '{ "note": "x", "n": null, "m": 1.0 }',
      '"x"',
      "[cut",
    ];

    for (const text of texts)
      expect(await shownOf({ payload: text })).toContain(JSON.stringify(text));
  });
});
