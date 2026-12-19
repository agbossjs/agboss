/**
 * #1620 AC2 — the answer of a write nobody stubbed is a value of the component's own output DTO:
 * the same seed gives the same value, a list holds `minItems` elements, an optional field is left
 * out, a `oneOf` is its first variant, and the value passes the DTO's own validation.
 */
import { describe, expect, it } from "vitest";
import { elementOf, synthesizedOutput } from "../../src/app/dry-run-dto.js";
import { asFixture } from "../helpers/as-fixture.js";
import { fieldsOf } from "../../src/dto/metadata.js";
import { fieldSurrogateOf } from "../../src/pii/surrogate/fields.js";
import { surrogateStreamOf } from "../../src/pii/surrogate/stream.js";
import { Bool, Integer, List, Nested, Text, validate } from "../../src/dto/index.js";
import type { DtoClass, FieldSpec } from "../../src/dto/types.js";
import { FileDto } from "../../src/dto/standard/file.js";
import { listOf, oneOf, optional } from "../../src/flow/dto-wrappers.js";

class AlphaDto {
  @Text({ prompt: "a name" })
  name!: string;

  @Text({ prompt: "a note", optional: true })
  note?: string;
}

class BetaDto {
  @Integer({ prompt: "a count" })
  count!: number;
}

describe("#1620 AC2 synthesized outputs", () => {
  it("AC2: the same seed gives the same value, another seed another", () => {
    expect(synthesizedOutput(AlphaDto, "a")).toEqual(synthesizedOutput(AlphaDto, "a"));
    expect(synthesizedOutput(AlphaDto, "a")).not.toEqual(synthesizedOutput(AlphaDto, "b"));
  });

  it("AC2: a value passes its DTO's validation; an optional field is left out", () => {
    const value = synthesizedOutput(AlphaDto, "x");

    expect(validate(AlphaDto, value)).toBeDefined();
    expect(value).not.toHaveProperty("note");
  });

  it("AC2: a oneOf is its first variant", () => {
    const value = synthesizedOutput(oneOf(AlphaDto, BetaDto), "x");

    expect(validate(AlphaDto, value)).toBeDefined();
  });

  it("AC2: a list output holds one element of its DTO", () => {
    const value = synthesizedOutput(listOf(BetaDto), "x") as unknown[];

    expect(value).toHaveLength(1);
    expect(validate(BetaDto, value[0])).toBeDefined();
  });
});

class Leaf {
  @Text({ prompt: "a name" })
  name!: string;
}

class Rich {
  @Text({ prompt: "p", example: "an example", default: "a default" })
  both!: string;

  @Text({ prompt: "p", default: "only default" })
  withDefault!: string;

  @Text({ prompt: "p", example: "only example", optional: true })
  optionalExample?: string;

  @Text(
    asFixture<{ prompt: string; optional: true }>({ prompt: "p", default: "kept", optional: true }),
  )
  optionalDefault?: string;

  @Text({ prompt: "p", optional: true })
  bare?: string;

  @List(Text, { prompt: "tags", minItems: 3 })
  tags!: string[];

  @List(Text, { prompt: "one", minItems: 0, optional: false })
  one!: string[];

  @List(Leaf, { prompt: "leaves", minItems: 2 })
  leaves!: Leaf[];

  @List(["red", "green"] as const, { prompt: "colours" })
  colours!: ("red" | "green")[];

  @Nested(Leaf)
  leaf!: Leaf;

  @Bool()
  flag!: boolean;
}

class Holder {
  @Nested(FileDto)
  file!: FileDto;
}

describe("#1620 AC2 the shape of a synthesized value", () => {
  /** The value of `Rich`, made in the test that reads it: a mutant that throws is a failed test. */
  const made = (): Record<string, unknown> =>
    synthesizedOutput(Rich, "s") as Record<string, unknown>;

  it("AC2: an example, else a default, stands in; an optional field without one is left out", () => {
    const value = made();
    expect(value).toMatchObject({
      both: "an example",
      withDefault: "only default",
      optionalExample: "only example",
      optionalDefault: "kept",
    });
    expect(value).not.toHaveProperty("bare");
  });

  it("AC2: a list holds minItems elements, at least one; a list of DTOs holds DTOs, of an enum its first value", () => {
    const value = made();
    expect(value.tags).toHaveLength(3);
    expect(value.one).toHaveLength(1);
    expect(value.leaves).toHaveLength(2);
    expect((value.leaves as Leaf[]).every((one) => typeof one.name === "string")).toBe(true);
    expect(value.colours).toEqual(["red"]);
    expect((value.leaf as Leaf).name).toEqual(expect.any(String));
    expect(value.flag).toEqual(expect.any(Boolean));
    expect(validate(Rich, value)).toBeDefined();
  });

  it("AC2: the elements of a list are made apart, by their place", () => {
    const value = made();
    const tags = value.tags as string[];

    expect(new Set(tags).size).toBe(3);
  });

  it("AC2: a file is a tiny inline file of a fixed name and type", () => {
    const file = (synthesizedOutput(Holder, "s") as { file: Record<string, unknown> }).file;

    expect(file).toEqual(
      FileDto.fromBytes(new Uint8Array([0x64, 0x72, 0x79]), {
        mediaType: "application/octet-stream",
        filename: "dry-run.bin",
      }),
    );
    expect(file).toMatchObject({ filename: "dry-run.bin", mediaType: "application/octet-stream" });
  });

  it("AC2: an optional output is its inner shape; a list of a oneOf holds its first variant", () => {
    expect(synthesizedOutput(optional(listOf(Leaf)), "s")).toEqual(
      synthesizedOutput(listOf(Leaf), "s"),
    );
    expect(synthesizedOutput(optional(Leaf), "s")).toEqual(synthesizedOutput(Leaf, "s"));
    const listed = synthesizedOutput(
      listOf(asFixture<DtoClass>(oneOf(Leaf, Rich))),
      "s",
    ) as unknown[];

    expect(listed).toHaveLength(1);
    expect(validate(Leaf, listed[0])).toBeDefined();
    expect(validate(Leaf, synthesizedOutput(oneOf(Leaf, Rich), "s"))).toBeDefined();
  });

  it("AC2: the value of a place depends on the seed and on the place, not on the call", () => {
    expect(synthesizedOutput(Leaf, "a")).toEqual(synthesizedOutput(Leaf, "a"));
    expect((synthesizedOutput(Leaf, "a") as Leaf).name).not.toBe(
      (synthesizedOutput(Leaf, "b") as Leaf).name,
    );
    const listed = synthesizedOutput(listOf(Leaf), "a") as Leaf[];
    expect(listed[0]).toEqual((synthesizedOutput(listOf(Leaf), "a") as Leaf[])[0]);
    expect(listed[0]).not.toEqual(synthesizedOutput(Leaf, "a"));
  });

  it("AC2: a chain of required DTOs deeper than the limit is cut, not followed for ever", () => {
    class Link0 {
      @Text({ prompt: "p" })
      end!: string;
    }
    let Last: DtoClass = Link0;
    for (let level = 1; level <= 14; level += 1) {
      const Inner = Last;
      class Link {
        @Nested(Inner)
        next!: object;
      }
      Last = Link;
    }

    let depth = 0;
    let at: unknown = synthesizedOutput(Last, "s");
    while (typeof at === "object" && at !== null && "next" in at) {
      at = at.next;
      depth += 1;
    }

    expect(depth).toBe(12);
    expect(at).toEqual({});
  });
});

/** The value the engine makes for the field `name` of `dto` at `path` under `seed`: where each value comes from. */
function surrogateAt(dto: new () => object, seed: string, path: string, name: string): unknown {
  const field = fieldsOf(dto as never).find((one) => one.name === name);
  if (field === undefined) throw new TypeError(`no field ${name}`);
  return fieldSurrogateOf({
    dto: dto.name,
    field,
    kindId: field.kind,
    stream: surrogateStreamOf(`dry-run:${seed}`, path),
  });
}

describe("#1620 AC2 where a value comes from", () => {
  it("AC2: a DTO output's fields are made at `$.<field>`", () => {
    expect(synthesizedOutput(Leaf, "s")).toEqual({
      name: surrogateAt(Leaf, "s", "$.name", "name"),
    });
  });

  it("AC2: the element of a list is made at `$[<index>].<field>`", () => {
    expect(synthesizedOutput(listOf(Leaf), "s")).toEqual([
      { name: surrogateAt(Leaf, "s", "$[0].name", "name") },
    ]);
  });

  it("AC2: the first variant of a oneOf is made at `$.<field>`, in a list at `$[0].<field>`", () => {
    expect(synthesizedOutput(oneOf(Leaf, Rich), "s")).toEqual({
      name: surrogateAt(Leaf, "s", "$.name", "name"),
    });
    expect(synthesizedOutput(listOf(asFixture<DtoClass>(oneOf(Leaf, Rich))), "s")).toEqual([
      { name: surrogateAt(Leaf, "s", "$[0].name", "name") },
    ]);
  });

  it("AC2: the elements of a list field are made at `<path>[<index>]`", () => {
    const value = synthesizedOutput(Rich, "s") as { tags: string[]; leaves: Leaf[] };

    expect(value.leaves[1]).toEqual({ name: surrogateAt(Leaf, "s", "$.leaves[1].name", "name") });
    const tags = fieldsOf(Rich as never).find((one) => one.name === "tags");
    const element = tags?.element;
    if (tags === undefined || element?.kind !== "scalar")
      throw new TypeError("tags are plain values");
    expect(value.tags[2]).toBe(
      fieldSurrogateOf({
        dto: "Rich",
        field: { ...tags, kind: element.scalar, element: undefined },
        kindId: element.scalar,
        stream: surrogateStreamOf("dry-run:s", "$.tags[2]"),
      }),
    );
  });
});

describe("#1620 AC2 the element of a list or nested field", () => {
  it("AC2: it is the field's element; a field with none is refused, naming the field", () => {
    const element = { kind: "scalar", scalar: "text" } as const;

    expect(elementOf(asFixture<FieldSpec>({ name: "tags", kind: "list-of", element }))).toBe(
      element,
    );
    expect(() => elementOf(asFixture<FieldSpec>({ name: "tags", kind: "list-of" }))).toThrow(
      "tags is a list-of field with no element",
    );
  });
});
