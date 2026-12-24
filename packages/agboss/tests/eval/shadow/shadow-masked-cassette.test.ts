/**
 * #1683 AC2 — the cassette's lookup in the masked domain (#1586 Q2): the kept call's input (surrogated on its own:
 * `syn-author-2`) and the candidate's (`syn-author-1`) are both read as the history stores them — a `sensitive` field
 * through one field key — so a hashless `mask()` field no longer diverges, `mask(part)` matches on its visible part and
 * `tokenize()` still tells one entity from another. Only the lookup key is projected: the answer is returned as kept.
 */
import { describe, expect, it } from "vitest";
import { Text } from "../../../src/dto/index.js";
import { maskedDtoValue } from "../../../src/dto/redact.js";
import { PiiAction } from "../../../src/pii/actions.js";
import {
  ShadowCassette,
  type ShadowCall,
  type ShadowInputShape,
  type ShadowProjection,
} from "../../../src/eval/shadow/shadow-cassette.js";
import { ShadowBoundary } from "../../../src/eval/shadow/shadow-kinds.js";
import { ShadowTripwire } from "../../../src/eval/shadow/shadow-tripwire.js";

class SendDto {
  @Text({ prompt: "the author", sensitive: PiiAction.mask() })
  author!: string;

  @Text({ prompt: "the card", sensitive: PiiAction.mask({ keepLast: 4 }) })
  card!: string;

  @Text({ prompt: "the customer", sensitive: PiiAction.tokenize() })
  customer!: string;

  @Text({ prompt: "the order" })
  order!: string;
}

const shape: ShadowInputShape = (input, mask) => maskedDtoValue(SendDto, input, mask);
const projection = (text: (value: string) => string = (value) => value): ShadowProjection => ({
  fieldKey: "shadow-replay:exec-1",
  text,
});
const sent = (over: Partial<SendDto> = {}): SendDto => ({
  author: "syn-author-2",
  card: "aaa-1-cret",
  customer: "user-7f3a@example.test",
  order: "7",
  ...over,
});
const call = (input: unknown, value: unknown = "kept"): ShadowCall => ({
  boundary: ShadowBoundary.Tool,
  name: "send-tool",
  input,
  hasInput: true,
  answer: { kind: "returns", value },
});
const cassetteOf = (kept: SendDto, text?: (value: string) => string): ShadowCassette =>
  new ShadowCassette([call(kept)], new ShadowTripwire(), projection(text));
const take = (cassette: ShadowCassette, live: SendDto) =>
  cassette.take(ShadowBoundary.Tool, "send-tool", live, { shape });

describe("#1683 AC2: a lookup in the masked domain", () => {
  it("AC2: a hashless mask() field no longer diverges: syn-author-1 against syn-author-2", () => {
    const cassette = cassetteOf(sent({ author: "syn-author-2" }));

    expect(take(cassette, sent({ author: "syn-author-1" }))).toEqual({
      kind: "returns",
      value: "kept",
    });
    expect(cassette.served).toBe(1);
  });

  it("AC2: mask(part): the visible part decides: the suffix kept matches, a corrupted one diverges", () => {
    expect(
      take(cassetteOf(sent({ card: "aaa-1-cret" })), sent({ card: "bbb-2-cret" })),
    ).toMatchObject({ kind: "returns" });
    expect(() =>
      take(cassetteOf(sent({ card: "aaa-1-cret" })), sent({ card: "bbb-2-xxxx" })),
    ).toThrow();
  });

  it("AC2: tokenize(): the same entity matches, a wrong one diverges", () => {
    expect(take(cassetteOf(sent()), sent())).toMatchObject({ kind: "returns" });
    expect(() => take(cassetteOf(sent()), sent({ customer: "user-bb11@example.test" }))).toThrow();
  });

  it("AC2: a field the DTO does not mark sensitive still decides", () => {
    expect(() => take(cassetteOf(sent()), sent({ author: "syn-author-1", order: "8" }))).toThrow();
  });

  it("AC2: a miss is the tripwire's: the boundary and the name, never an input", () => {
    const tripwire = new ShadowTripwire();
    const cassette = new ShadowCassette([call(sent())], tripwire, projection());

    expect(() => take(cassette, sent({ order: "9" }))).toThrow();
    expect(tripwire.first).toEqual({ boundary: ShadowBoundary.Tool, name: "send-tool" });
  });

  it("AC2: only the lookup key is projected: the answer comes back as kept, surrogates and all", () => {
    const answer = { reply: "to syn-author-2", nested: { who: "user-7f3a@example.test" } };
    const cassette = new ShadowCassette([call(sent(), answer)], new ShadowTripwire(), projection());

    expect(take(cassette, sent({ author: "syn-author-9" }))).toEqual({
      kind: "returns",
      value: answer,
    });
  });

  it("AC2: the same calls are served in the order they were made", () => {
    const cassette = new ShadowCassette(
      [
        call(sent({ author: "syn-author-1" }), "first"),
        call(sent({ author: "syn-author-2" }), "second"),
      ],
      new ShadowTripwire(),
      projection(),
    );

    expect(take(cassette, sent()).kind).toBe("returns");
    expect(take(cassette, sent())).toEqual({ kind: "returns", value: "second" });
    expect(() => take(cassette, sent())).toThrow();
  });

  it("AC2: the observability mask's text is applied to both sides", () => {
    const hide = (text: string): string => text.replace(/user-[0-9a-f]+@/gu, "<email>@");
    const cassette = cassetteOf(sent({ customer: "plain" }), hide);

    // both sides' customers go through the field's token first: the text mask sees tokens, never the email
    expect(() => take(cassette, sent({ customer: "other" }))).toThrow();
    const noField = new ShadowCassette(
      [
        {
          boundary: ShadowBoundary.Rag,
          name: "docs",
          input: "mail user-aa11@x",
          hasInput: true,
          answer: { kind: "returns", value: 1 },
        },
      ],
      new ShadowTripwire(),
      projection(hide),
    );
    expect(noField.take(ShadowBoundary.Rag, "docs", "mail user-bb22@x")).toMatchObject({
      kind: "returns",
    });
    expect(() => noField.take(ShadowBoundary.Rag, "docs", "other")).toThrow();
  });

  it("AC2: a file in a call is compared by what a record shows of it, never its bytes", () => {
    const file = (inline: string) => ({
      mediaType: "image/png",
      sha256: "a".repeat(64),
      sizeBytes: 3,
      inline,
    });
    const cassette = new ShadowCassette(
      [
        {
          boundary: ShadowBoundary.Mcp,
          name: "m__t",
          input: { f: file("AAAA") },
          hasInput: true,
          answer: { kind: "returns", value: 1 },
        },
      ],
      new ShadowTripwire(),
      projection(),
    );

    expect(cassette.take(ShadowBoundary.Mcp, "m__t", { f: file("BBBB") })).toMatchObject({
      kind: "returns",
    });
  });

  it("AC2: a projection with no text mask reads the strings as they are", () => {
    const kept = {
      boundary: ShadowBoundary.Rag,
      name: "docs",
      input: "mail user-aa11@x",
      hasInput: true,
      answer: { kind: "returns", value: 1 },
    } satisfies ShadowCall;
    const cassette = new ShadowCassette([kept], new ShadowTripwire(), { fieldKey: "k" });

    expect(() => cassette.take(ShadowBoundary.Rag, "docs", "mail user-bb22@x")).toThrow();
    expect(cassette.take(ShadowBoundary.Rag, "docs", "mail user-aa11@x")).toMatchObject({
      kind: "returns",
    });
  });

  it("AC2: a name with no kept call is a miss, and another name's calls are not its own", () => {
    const cassette = new ShadowCassette([call(sent())], new ShadowTripwire(), projection());

    expect(() => cassette.take(ShadowBoundary.Tool, "other-tool", undefined)).toThrow();
    expect(() => cassette.take(ShadowBoundary.Tool, "other-tool", sent())).toThrow();
  });

  it("AC2: without a projection a lookup is the canonical input, as before", () => {
    const cassette = new ShadowCassette([call({ b: 2, a: 1 })], new ShadowTripwire());

    expect(cassette.take(ShadowBoundary.Tool, "send-tool", { a: 1, b: 2 })).toMatchObject({
      kind: "returns",
    });
    expect(() => cassette.take(ShadowBoundary.Tool, "send-tool", { a: 2, b: 2 })).toThrow();
  });
});
