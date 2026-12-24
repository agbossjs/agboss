/**
 * #1316c review: the offload keys a file by the digest of its own bytes, never by a claimed one (a
 * caller claiming another file's digest could poison or overwrite it); a malformed digest or a wrong
 * size is refused before anything is saved. A tool's output refused for its files is no output with an
 * error text: whatever the check throws, the loop withholds the answer (#1763).
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { FileError } from "../../src/core/error-families/remote-errors.js";
import type { FileDto } from "../../src/dto/standard/file.js";
import { offloadableOutput } from "../../src/graph/agent-loop/call-output.js";
import { FileRefusal, FileUnavailableReason, fileRefused } from "../../src/files/file-errors.js";
import { offloadedInlineFiles } from "../../src/files/inline-cap.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryFileRepository } from "../../src/infrastructure/in-memory-file.repository.js";

const bytes = Buffer.alloc(70 * 1024, "p");
const own = createHash("sha256").update(bytes).digest("hex");
const other = createHash("sha256").update("another file").digest("hex");

const file = (rest: Partial<FileDto> = {}): FileDto => ({
  mediaType: "text/plain",
  inline: bytes.toString("base64"),
  ...rest,
});

const offload = async (files: FileDto[]) => {
  const store = new InMemoryFileRepository(new InMemoryDatabase());
  const run = offloadedInlineFiles(files, {
    store,
    tenantId: "t",
    ownerId: "o",
    now: new Date(0),
  });
  return {
    store,
    failure: await run.then(
      () => undefined,
      (error: unknown) => error,
    ),
  };
};

describe("the offload's key is the bytes' own digest", () => {
  it("a claimed digest of another file is refused: nothing is saved under it", async () => {
    const claimed = file({ sha256: other });

    const { store, failure } = await offload([claimed]);

    expect(failure).toBeInstanceOf(FileError.Unavailable);
    expect(failure).toMatchObject({ reason: FileUnavailableReason.DigestMismatch });
    expect(await store.findMetadata({ tenantId: "t", fileId: `o.${other}` })).toBeUndefined();
    expect(claimed.inline).toBeDefined();
  });

  it("a malformed digest (a path, upper case, short) is refused before it is used in a key", async () => {
    for (const sha256 of ["../../etc/passwd", own.toUpperCase(), own.slice(1), ""]) {
      const { failure } = await offload([file({ sha256 })]);
      expect(failure).toMatchObject({ reason: FileUnavailableReason.DigestMismatch });
    }
  });

  it("a wrong sizeBytes is refused", async () => {
    const { failure } = await offload([file({ sha256: own, sizeBytes: 5 })]);
    expect(failure).toMatchObject({ reason: FileUnavailableReason.DigestMismatch });
  });

  it("one bad file among good ones: none is saved", async () => {
    const { store, failure } = await offload([file({ sha256: own }), file({ sha256: other })]);
    expect(failure).toBeDefined();
    expect(await store.findMetadata({ tenantId: "t", fileId: `o.${own}` })).toBeUndefined();
  });

  it("no digest: the computed one names the file and is written to the descriptor", async () => {
    const bare = file();

    const { store, failure } = await offload([bare]);

    expect(failure).toBeUndefined();
    expect(bare).toMatchObject({ fileId: `o.${own}`, sha256: own, sizeBytes: bytes.byteLength });
    expect((await store.findMetadata({ tenantId: "t", fileId: `o.${own}` }))?.sha256).toBe(own);
  });
});

describe("a tool's output whose files the cap refuses (#1763)", () => {
  const okOutput = { kind: "ok", value: {} } as const;
  const failing = (error: Error) => ({
    inlineFiles: {
      check: () => {
        throw error;
      },
      offload: () => Promise.resolve(),
    },
  });

  it("InlineTooLarge is thrown: the tool has run, so it is no tool error", () => {
    const refusal = fileRefused({ refusal: FileRefusal.InlineTooLarge, sizeBytes: 99 });

    expect(() => offloadableOutput(failing(refusal), okOutput)).toThrow(refusal);
  });

  it("any other error is thrown too: its text never reaches the model", () => {
    const error = new Error("s3 says: secret-bucket key sk_live_123");

    expect(() => offloadableOutput(failing(error), okOutput)).toThrow(error);
  });
});
