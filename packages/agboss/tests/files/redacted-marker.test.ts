/**
 * #1703 (files-pii mutation shard): a redacted copy's parts are marked, structurally, in the judge's view
 * of a file and in the guardrail's: never by a heading. An original is never marked.
 */
import { describe, expect, it } from "vitest";
import type { FileContent } from "../../src/files/file-bytes.js";
import { isRedactedPiece, type FilePiece } from "../../src/files/file-pieces.js";
import type { FileMask } from "../../src/files/file-mask.js";
import { guardedFilesOf } from "../../src/files/guarded-files.js";
import { redactedViewOf } from "../../src/files/redacted-view.js";
import { FileView } from "../../src/files/model-files.js";
import { filePiecesOf, type FileBatch, type ViewedFile } from "../../src/files/visit-files.js";
import { kilobytes } from "../../src/units/index.js";
import { inline, PNG_BYTES } from "./reader.factory.js";
import { batchOf, maskOf, png, runtimeOf } from "./mutation-b-redacted-view.fixture.js";

const marked = (pieces: readonly FilePiece[]): boolean[] =>
  pieces.filter((piece) => piece.kind !== "text").map((piece) => isRedactedPiece(piece));

describe("the redacted view of a file", () => {
  it("marks its parts where a mask redacted it, and not where there was nothing to hide", async () => {
    const withMask = await redactedViewOf(batchOf(runtimeOf(), maskOf()), png(), "### a");
    const without = await redactedViewOf(batchOf(runtimeOf(), undefined), png(), "### a");

    expect(marked(withMask.pieces)).toEqual([true]);
    expect(marked(without.pieces)).toEqual([false]);
  });
});

describe("the files a visit builds", () => {
  const batchOver = (views: FileView[], hasMask: boolean): FileBatch => {
    const runtime = runtimeOf();
    const base = batchOf(runtime, hasMask ? maskOf() : undefined);
    return {
      ...base,
      runtime: { ...runtime, settings: { ...runtime.settings, views } },
      files: [{ descriptor: inline(PNG_BYTES, "image/png", "a.png"), field: "f", producer: "p" }],
    };
  };

  it("a redacted view under a mask is told so; every other is exactly as it was", async () => {
    const redacted = await filePiecesOf(batchOver([FileView.Redacted], true));
    const redactedNoMask = await filePiecesOf(batchOver([FileView.Redacted], false));
    const original = await filePiecesOf(batchOver([FileView.Original], true));
    const originalNoMask = await filePiecesOf(batchOver([FileView.Original], false));

    expect(redacted.viewed.map((file) => file.isRedacted)).toEqual([true]);
    expect(redactedNoMask.viewed).toEqual([
      { content: expect.anything(), heading: expect.any(String) },
    ]);
    expect(Object.keys(redactedNoMask.viewed[0] ?? {}).sort()).toEqual(["content", "heading"]);
    expect(Object.keys(original.viewed[0] ?? {}).sort()).toEqual(["content", "heading"]);
    expect(Object.keys(originalNoMask.viewed[0] ?? {}).sort()).toEqual(["content", "heading"]);
  });
});

describe("the files a guardrail checks", () => {
  const room = kilobytes(8);
  const pdf: FileContent = {
    mediaType: "application/pdf",
    filename: "a.pdf",
    bytes: new TextEncoder().encode("AAA"),
    sha256: "s",
  };
  const mask: FileMask = {
    policyHash: "p",
    known: {},
    redaction: { kinds: [], values: [], blocked: [], isModelChecked: false },
    redactionDigestOf: () => "d",
    maskCacheKeyOf: (text) => text,
    refusalForKind: () => Promise.resolve(undefined),
    mask: (text) => Promise.resolve({ text, tokens: {}, usage: [] }),
  };
  const viewed = (heading: string, isRedacted?: true): ViewedFile => ({
    content: pdf,
    heading,
    ...(isRedacted === undefined ? {} : { isRedacted }),
  });

  it.each([
    ["without a mask", undefined],
    ["under a mask", mask],
  ])(
    "%s: the redacted view's parts are marked, an original's are not, whatever its heading says",
    async (_, using) => {
      const guarded = await guardedFilesOf(
        [
          viewed("### doc (a, redacted)", true),
          viewed("### doc (memo, redacted)"),
          viewed("### doc"),
        ],
        room,
        using,
      );

      expect(guarded.files.map((file) => marked(file.pieces))).toEqual([[true], [false], [false]]);
      expect(guarded.files.map((file) => file.isMasked)).toEqual(
        using === undefined ? [undefined, undefined, undefined] : [true, true, true],
      );
    },
  );
});
