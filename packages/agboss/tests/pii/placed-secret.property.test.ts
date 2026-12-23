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

const graph = { type: Object, nodes: new Map(), dtos: new Map() };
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
    ["a cut JSON text", { payload: `{"a":{"cardNumber":"${CARD}` }],
  ])("in %s: hidden in every read", async (_, value) => {
    expect(await shownOf(value)).not.toContain(CARD);
  });

  it("at a random depth among random fields: hidden in every read", async () => {
    await fc.assert(
      fc.asyncProperty(placed, async (value) => {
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
});
