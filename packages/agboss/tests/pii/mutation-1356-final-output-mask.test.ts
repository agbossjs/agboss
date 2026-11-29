/**
 * #1356 (files-pii mutation shard): the stored form of a final output and a start input, each rule on its own —
 * which key makes the tokens, which class of several an item is masked as, an optional or a missing value,
 * what a judge reads, and what the start line of a turn holds.
 */
import { describe, expect, it, vi } from "vitest";
import { Text } from "../../src/dto/index.js";
import { displayMask } from "../../src/dto/redact.js";
import { ComponentKind } from "../../src/flow/runtime/records.js";
import { listOf, optional, PiiAction } from "../../src/index.js";
import {
  maskedOutputOf,
  maskedStartInput,
  storedFieldMask,
  storedJudgedOutput,
  storedStartLine,
} from "../../src/pii/final-output-mask.js";
import type { PiiRuntime } from "../../src/pii/runtime.js";
import { tokenOf } from "../../src/pii/tokens.js";

class NoteDto {
  @Text({ prompt: "text" })
  text!: string;

  @Text({ prompt: "author", optional: true, sensitive: PiiAction.mask() })
  author?: string;

  @Text({ prompt: "reporter", optional: true, sensitive: PiiAction.tokenize() })
  reporter?: string;
}

class CodeDto {
  @Text({ prompt: "code" })
  code!: string;

  @Text({ prompt: "secret", optional: true, sensitive: PiiAction.mask() })
  secret?: string;
}

const piiOf = (fieldKey: string, previousFieldKey?: string): PiiRuntime =>
  ({
    fieldKey,
    previousFieldKey,
    observability: { value: (value: unknown) => Promise.resolve({ observed: value }) },
  }) as never;

describe("#1356: the key a stored token is made under", () => {
  const output = { text: "t", reporter: "reporter-1" };
  const shown = (mask: ReturnType<typeof storedFieldMask>) =>
    (maskedOutputOf([NoteDto], output, mask) as { reporter: string }).reporter;

  it("the execution's key, else the workflow's field key", () => {
    expect(shown(storedFieldMask(undefined))).toBe("<reporter>");
    expect(shown(storedFieldMask(piiOf("field")))).toBe(
      tokenOf("reporter", "reporter-1", "field", {}),
    );
    expect(shown(storedFieldMask(piiOf("field"), { piiKey: "own" }))).toBe(
      tokenOf("reporter", "reporter-1", "own", {}),
    );
    expect(shown(storedFieldMask(piiOf("field"), { piiKey: null }))).toBe(
      tokenOf("reporter", "reporter-1", "field", {}),
    );
  });

  it("the execution's tokens are known to it: a prefix another value holds is skipped", () => {
    const digest = tokenOf("reporter", "reporter-1", "own", {});
    const taken = { [digest]: "somebody-else" };

    const token = shown(storedFieldMask(piiOf("field"), { piiKey: "own", piiTokens: taken }));

    expect(token).not.toBe(digest);
    expect(token.startsWith(digest.slice(0, 10))).toBe(true);
  });

  it("the key rotated out serves only while the execution has no key of its own", () => {
    const oldToken = tokenOf("reporter", "reporter-1", "was", {});
    const held = { [oldToken]: "reporter-1" };

    expect(shown(storedFieldMask(piiOf("field", "was"), { piiTokens: held }))).toBe(oldToken);
    expect(shown(storedFieldMask(piiOf("field", "was"), { piiKey: "own", piiTokens: held }))).toBe(
      tokenOf("reporter", "reporter-1", "own", {}),
    );
  });
});

class PlainShared {
  @Text({ prompt: "text" })
  text!: string;

  @Text({ prompt: "shared", optional: true })
  shared?: string;
}

class SensitiveShared {
  @Text({ prompt: "code" })
  code!: string;

  @Text({ prompt: "shared", optional: true, sensitive: PiiAction.mask() })
  shared?: string;
}

describe("#1356: an item of several classes is masked as the one it is", () => {
  it("only as the class it matches: the other's sensitive field of the same name is not touched", () => {
    const classes = [PlainShared, SensitiveShared];

    expect(maskedOutputOf(classes, { text: "t", shared: "kept" }, displayMask)).toEqual({
      text: "t",
      shared: "kept",
    });
    expect(maskedOutputOf(classes, { code: "c", shared: "hidden" }, displayMask)).toEqual({
      code: "c",
      shared: "<shared>",
    });
  });

  const classes = [NoteDto, CodeDto];

  it("by the class it matches strictly; one class alone is masked as it is", () => {
    expect(maskedOutputOf(classes, { code: "c", secret: "s" }, displayMask)).toEqual({
      code: "c",
      secret: "<secret>",
    });
    expect(maskedOutputOf(classes, { text: "t", author: "a" }, displayMask)).toEqual({
      text: "t",
      author: "<author>",
    });
    expect(maskedOutputOf([CodeDto], { code: "c", secret: "s", extra: 1 }, displayMask)).toEqual({
      code: "c",
      secret: "<secret>",
      extra: 1,
    });
  });

  it("by every class, when it matches none: it fails closed", () => {
    const loose = { author: "a", secret: "s" };

    expect(maskedOutputOf(classes, loose, displayMask)).toEqual({
      author: "<author>",
      secret: "<secret>",
    });
    expect(maskedOutputOf(classes, [loose, { code: "c", secret: "s" }], displayMask)).toEqual([
      { author: "<author>", secret: "<secret>" },
      { code: "c", secret: "<secret>" },
    ]);
  });

  it("no class: the output as it is", () => {
    const output = { author: "a" };

    const list = [output];

    expect(maskedOutputOf([], output, displayMask)).toBe(output);
    expect(maskedOutputOf([], list, displayMask)).toBe(list);
  });
});

const finishGraph = {
  nodes: new Map([
    ["f", { declaration: { kind: ComponentKind.WorkflowFinish, options: { output: NoteDto } } }],
  ]),
} as never;
const startGraph = (input: unknown) =>
  ({
    nodes: new Map([
      ["s", { declaration: { kind: ComponentKind.WorkflowStart, options: { input } } }],
    ]),
  }) as never;

describe("#1356: what an eval's judge reads", () => {
  const output = { text: "t", author: "zoe" };

  it("the stored output of its finish, then the observability policies over it", async () => {
    const deps = { graph: finishGraph, pii: piiOf("field") };

    expect(await storedJudgedOutput(deps, "f", output)).toEqual({
      observed: { text: "t", author: "<author>" },
    });
  });

  it("with no finish named, the output as it is, then the policies; with no PII runtime, the stored one", async () => {
    expect(
      await storedJudgedOutput({ graph: finishGraph, pii: piiOf("field") }, undefined, output),
    ).toEqual({
      observed: output,
    });
    expect(await storedJudgedOutput({ graph: finishGraph }, "f", output)).toEqual({
      text: "t",
      author: "<author>",
    });
    expect(await storedJudgedOutput({ graph: finishGraph }, undefined, output)).toBe(output);
  });
});

describe("#1356: the input of a start", () => {
  const note = { text: "t", author: "zoe" };
  const masked = { text: "t", author: "<author>" };

  it("an optional value that is missing stays missing; one that is there is masked", () => {
    const graph = startGraph({ note: optional(NoteDto) });

    expect(maskedStartInput(graph, "s", { note: undefined }, displayMask)).toEqual({
      note: undefined,
    });
    expect(maskedStartInput(graph, "s", { note }, displayMask)).toEqual({ note: masked });
    expect(maskedStartInput(startGraph(optional(NoteDto)), "s", undefined, displayMask)).toBe(
      undefined,
    );
    expect(maskedStartInput(startGraph(optional(NoteDto)), "s", note, displayMask)).toEqual(masked);
  });

  it("a list: each item as the class it is", () => {
    const graph = startGraph(listOf(NoteDto, CodeDto));

    expect(maskedStartInput(graph, "s", [note, { code: "c", secret: "s" }], displayMask)).toEqual([
      masked,
      { code: "c", secret: "<secret>" },
    ]);
  });

  it("a map of fields: a value that is no map stays, a field nobody declared stays", () => {
    const graph = startGraph({ note: NoteDto });

    for (const input of [null, "text", 5, [note]])
      expect(maskedStartInput(graph, "s", input, displayMask)).toBe(input);
    expect(maskedStartInput(graph, "s", { note, other: { author: "x" } }, displayMask)).toEqual({
      note: masked,
      other: { author: "x" },
    });
  });

  it("a name that is no start stays as it is", () => {
    expect(maskedStartInput(startGraph(NoteDto), "nope", note, displayMask)).toBe(note);
    expect(maskedStartInput(finishGraph, "f", note, displayMask)).toBe(note);
  });
});

describe("#1356: the start line of a turn", () => {
  const note = { text: "t", author: "zoe" };

  it("is the stored input, then the observability policies when there is a runtime", async () => {
    const observed = vi.fn((value: unknown) => Promise.resolve({ observed: value }));
    const pii = { ...piiOf("field"), observability: { value: observed } } as never;

    expect(await storedStartLine({ graph: startGraph(NoteDto), pii }, "s", note)).toBe(
      'start s: {"observed":{"author":"<author>","text":"t"}}',
    );
    expect(observed).toHaveBeenCalledOnce();
    expect(await storedStartLine({ graph: startGraph(NoteDto) }, "s", note)).toBe(
      'start s: {"author":"<author>","text":"t"}',
    );
  });
});
