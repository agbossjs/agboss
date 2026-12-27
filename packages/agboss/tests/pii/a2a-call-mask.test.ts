/**
 * #1763 — how a kept record shows a call to an `@A2AAgent`: every field named like a `sensitive` one of the workflow
 * hidden, wherever it stands and whatever the value looks like; the text of an error that may quote the request never.
 */
import { describe, expect, it } from "vitest";
import { Nested, Text } from "../../src/dto/index.js";
import { recordField } from "../../src/dto/metadata.js";
import { METADATA_KEY } from "../../src/polyfills/symbol-metadata.js";
import type { DtoClass } from "../../src/dto/types.js";
import { maskedA2ACallOf } from "../../src/pii/a2a-call-mask.js";
import { NOT_HIDDEN } from "../../src/pii/hidden-on-failure.js";
import { PiiAction } from "../../src/pii/index.js";
import { HIDDEN_CALL, rememberPeerDtos } from "../../src/pii/record-dtos.js";
import { HIDDEN_ERROR_TEXT } from "../../src/pii/sensitive-names.js";

const CARD = "4111-1111-1111-1111";

class AskDto {
  @Text({ prompt: "what to charge" })
  text!: string;

  @Text({ prompt: "the card", sensitive: PiiAction.mask() })
  card!: string;

  @Text({ prompt: "a heavy note", optional: true, observability: "summary" })
  note?: string;
}

/** The peer's answer echoes the card in a field it does not mark. */
class EchoDto {
  @Text({ prompt: "what was asked" })
  text!: string;

  @Text({ prompt: "the card, as shown to all" })
  card!: string;
}

/** A path's DTO, its field no part of the peer's contract. */
class CustomerDto {
  @Text({ prompt: "the customer's email", sensitive: PiiAction.mask() })
  email!: string;
}

class PlainDto {
  @Text({ prompt: "a text" })
  text!: string;
}

const depsOf = (peer: { input?: DtoClass; output?: DtoClass }, paths: readonly DtoClass[] = []) => {
  const graph = { nodes: new Map(), dtos: new Map(paths.map((dto) => [dto.name, dto] as const)) };
  rememberPeerDtos(graph, [{ agent: "desk-agent", ...peer }]);
  return { graph };
};

const shown = (
  deps: ReturnType<typeof depsOf>,
  call: { readonly input: unknown; readonly output?: unknown },
  agent = "desk-agent",
) => maskedA2ACallOf(deps, "default")({ agent, ...call });

const error = {
  name: "PeerError",
  code: "a2a.failed",
  lineage: ["a2a.failed"],
  message: `card ${CARD} was refused`,
  details: { card: CARD },
  cause: { name: "Error", code: "Error", lineage: ["Error"], message: CARD },
};

describe("#1763: a kept A2A call", () => {
  it("a field the contract marks is hidden on both sides, also where the other side's DTO declares it clear", () => {
    const deps = depsOf({ input: AskDto, output: EchoDto });
    const value = { text: "hi", card: CARD };

    expect(shown(deps, { input: value, output: value })).toMatchObject({
      input: { text: "hi", card: "<card>" },
      output: { text: "hi", card: "<card>" },
    });
  });

  it.each([
    ["a field too many", { text: "hi", card: CARD, orderId: "42" }],
    ["a field missing", { card: CARD }],
    ["a value a policy or the code rewrote to another kind", { text: 7, card: { digits: CARD } }],
    ["the DTO's fields below another object, in a list", { order: [{ lines: [{ card: CARD }] }] }],
    ["only the other side's shape", { text: "hi", card: CARD, note: 7 }],
  ])("no DTO's value (%s): the field is hidden by its name", (_, input) => {
    const text = JSON.stringify(shown(depsOf({ input: AskDto, output: EchoDto }), { input }));

    expect(text).not.toContain(CARD);
    expect(text).toContain('"card":"<card>"');
  });

  it("a sensitive field of the workflow's own DTOs given to a peer that does not declare it is hidden too", () => {
    const deps = depsOf({ input: PlainDto }, [CustomerDto]);
    const input = { text: "hi", email: "zoe@example.com" };

    expect(shown(deps, { input }).input).toEqual({ text: "hi", email: "<email>" });
  });

  it("a summarised field stays a summary in a value one field too wide, nothing in it clear", () => {
    const input = { text: "hi", card: CARD, note: `long ${CARD}`, orderId: "42" };
    const kept = shown(depsOf({ input: AskDto }), { input }).input;

    expect(kept).toMatchObject({ card: "<card>", note: { $summary: "text" }, orderId: "42" });
    expect(JSON.stringify(kept)).not.toContain(CARD);
  });

  it("nothing given stays nothing; a call with no output has none", () => {
    const kept = shown(depsOf({ input: AskDto }), { input: { card: null, note: undefined } });

    expect(kept).toStrictEqual({ agent: "desk-agent", input: { card: null, note: undefined } });
  });

  it("the text of its error, of its causes and its details are hidden; its codes are kept", () => {
    const kept = maskedA2ACallOf(
      depsOf({ input: AskDto }),
      "default",
    )({
      agent: "desk-agent",
      input: {},
      error,
    });

    expect(JSON.stringify(kept)).not.toContain(CARD);
    expect(kept.error).toEqual({
      name: "PeerError",
      code: "a2a.failed",
      lineage: ["a2a.failed"],
      message: HIDDEN_ERROR_TEXT,
      cause: { name: "Error", code: "Error", lineage: ["Error"], message: HIDDEN_ERROR_TEXT },
    });
  });

  it("an error of a contract with nothing sensitive is kept unless the input held such a field; one of an agent of no contract never is", () => {
    const mask = maskedA2ACallOf(depsOf({ input: PlainDto }, [CustomerDto]), "default");

    expect(mask({ agent: "desk-agent", input: {}, error }).error).toBe(error);
    const given = mask({ agent: "desk-agent", input: { a: [{ email: "zoe" }] }, error });
    expect(given.error.message).toBe(HIDDEN_ERROR_TEXT);
    const answered = maskedA2ACallOf(depsOf({ output: AskDto }), "default");
    expect(answered({ agent: "desk-agent", input: {}, error }).error.message).toBe(
      HIDDEN_ERROR_TEXT,
    );
    const stranger = mask({ agent: "stranger-agent", input: {}, error });
    expect(stranger.input).toBe(HIDDEN_CALL);
    expect(JSON.stringify(stranger)).not.toContain(CARD);
  });

  it("caches summary fields per DTO map, handles cyclic and nested summary DTOs, empty error messages, no cause, and thrown-value fallback", () => {
    class ChildSummaryDto {
      @Text({ optional: true, observability: "summary" })
      big?: string;
    }
    class CyclicSummaryDto {
      @Nested(ChildSummaryDto, { optional: true })
      child?: ChildSummaryDto;
      next?: CyclicSummaryDto;
    }
    const cyclicMeta = Reflect.get(CyclicSummaryDto, METADATA_KEY) as
      DecoratorMetadataObject | undefined;
    if (cyclicMeta !== undefined)
      recordField(cyclicMeta, {
        name: "next",
        kind: "nested",
        optional: true,
        settings: {},
        element: { kind: "dto", dto: CyclicSummaryDto },
        isPrivate: false,
      });
    let valuesReads = 0;
    const base = new Map<string, DtoClass>([["CyclicSummaryDto", CyclicSummaryDto]]);
    const origValues = base.values.bind(base);
    base.values = () => {
      valuesReads += 1;
      return origValues();
    };
    const deps = { graph: { nodes: new Map(), dtos: base } };
    const mask1 = maskedA2ACallOf(deps, "default");
    const readsAfterFirst = valuesReads;
    const mask2 = maskedA2ACallOf(deps, "default");
    // summaryFieldsOf cached on the second call (no extra dtos.values() read)
    expect(valuesReads).toBe(readsAfterFirst);
    const out = mask1({ agent: "desk-agent", input: { big: "hello world" } });
    expect(out.input).toMatchObject({ big: { $summary: "text" } });
    expect(mask2({ agent: "desk-agent", input: { big: "hello world" } }).input).toMatchObject({
      big: { $summary: "text" },
    });

    // empty error message stays empty; absent cause is omitted (run with a remembered peer so hiddenErrorOf executes)
    const emptyErr = { name: "E", code: "e", lineage: ["e"], message: "" };
    const peerMask = maskedA2ACallOf(depsOf({ input: AskDto }), "default");
    const keptEmpty = peerMask({ agent: "desk-agent", input: {}, error: emptyErr });
    expect(keptEmpty.error).not.toBe(emptyErr);
    expect(keptEmpty.error.message).toBe("");
    expect(keptEmpty.error).not.toHaveProperty("cause");

    // fallback when reading call throws: preserves absence/presence of output and error
    const hostileInput = Object.defineProperty({}, "x", {
      enumerable: true,
      get() {
        throw new Error("boom");
      },
    });
    const noExtra = mask1({ agent: "desk-agent", input: hostileInput });
    expect(noExtra.input).toBe(NOT_HIDDEN);
    expect(noExtra).not.toHaveProperty("output");
    expect(noExtra).not.toHaveProperty("error");

    const withAll = mask1({
      agent: "desk-agent",
      input: hostileInput,
      output: "y",
      error,
    });
    expect(withAll.input).toBe(NOT_HIDDEN);
    expect(withAll.output).toBe(NOT_HIDDEN);
    expect(withAll.error.message).toBe(HIDDEN_ERROR_TEXT);
  });
});
