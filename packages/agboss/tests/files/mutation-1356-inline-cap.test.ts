/**
 * #1356 (files-pii mutation shard): the inline cap's exact edges and order — which files leave a payload,
 * the size a refusal reports, and the facts of a file saved by the offload.
 */
import { describe, expect, it } from "vitest";
import { FileError } from "../../src/core/error-families/remote-errors.js";
import { FileDto } from "../../src/dto/standard/file.js";
import {
  assertInlineFits,
  assertOffloadable,
  filesToOffload,
  MAX_INLINE_FILE_BYTES,
  MAX_INLINE_PAYLOAD_BYTES,
  offloadedInlineFiles,
} from "../../src/files/inline-cap.js";
import { InlineFileRepository } from "../../src/infrastructure/file.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryFileRepository } from "../../src/infrastructure/in-memory-file.repository.js";
import type { NewFile } from "../../src/infrastructure/file.repository.js";
import { hours } from "../../src/units/index.js";

const NOW = new Date("2026-01-05T09:00:00.000Z");
const fileOf = (size: number, seed: number, filename?: string): FileDto =>
  FileDto.fromBytes(new Uint8Array(size).fill(seed), {
    mediaType: "application/pdf",
    ...(filename === undefined ? {} : { filename }),
  });

describe("#1356: the caps are exact", () => {
  it("a file of exactly 64 KB counts toward the payload, one byte over leaves at once", () => {
    const four = [1, 2, 3, 4].map((seed) => fileOf(MAX_INLINE_FILE_BYTES, seed));
    const tiny = fileOf(1, 9);

    expect(filesToOffload(four)).toEqual([]); // 4 x 64 KB is exactly 256 KB: it fits
    expect(MAX_INLINE_PAYLOAD_BYTES).toBe(4 * MAX_INLINE_FILE_BYTES);
    // one byte more than 256 KB: one of the 64 KB files leaves, never the one byte
    expect(filesToOffload([...four, tiny])).toEqual([four[0]]);
    expect(filesToOffload([fileOf(MAX_INLINE_FILE_BYTES + 1, 5)])).toHaveLength(1);
  });

  it("the largest leave first, whatever the order they arrive in", () => {
    const sizes = [1000, 60_000, 50_000, 60_001, 30_000, 60_002, 20_000];
    const ascending = [...sizes].sort((a, b) => a - b).map((size, i) => fileOf(size, i + 1));
    const descending = [...ascending].reverse();
    const sizeOf = (file: FileDto) => Buffer.from(file.inline ?? "", "base64").byteLength;
    // 281 003 bytes: 18 859 over; the largest 60 002 leaves, and that is enough
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(281_003);

    for (const order of [ascending, descending, [...ascending.slice(2), ...ascending.slice(0, 2)]])
      expect(filesToOffload(order).map(sizeOf)).toEqual([60_002]);
  });

  it("files over the cap and the largest of the rest leave together, each once, the over-sized first", () => {
    const big = fileOf(MAX_INLINE_FILE_BYTES + 5, 1);
    const rest = [60_000, 60_000, 60_000, 60_000, 30_000].map((size, i) => fileOf(size, i + 2));

    const leaving = filesToOffload([...rest, big]);

    expect(leaving).toEqual([big, rest[0]]);
    expect(new Set(leaving).size).toBe(2);
  });

  it("a refusal reports the size of the largest file that cannot leave", () => {
    const sizes = [
      MAX_INLINE_FILE_BYTES + 10,
      MAX_INLINE_FILE_BYTES + 700,
      MAX_INLINE_FILE_BYTES + 3,
    ];
    const files = sizes.map((size, i) => fileOf(size, i + 1));

    try {
      assertInlineFits(files, new InlineFileRepository());
      expect.unreachable("refused");
    } catch (error) {
      expect(error).toBeInstanceOf(FileError.Refused);
      expect((error as FileError.Refused).sizeBytes).toBe(MAX_INLINE_FILE_BYTES + 700);
    }
    expect(() => {
      assertInlineFits([], new InlineFileRepository());
    }).not.toThrow();
    expect(() => {
      assertInlineFits(files, new InMemoryFileRepository(new InMemoryDatabase()));
    }).not.toThrow();
    expect(() => {
      assertOffloadable(files, new InlineFileRepository());
    }).toThrow(FileError.Refused);
  });
});

class RecordingStore extends InMemoryFileRepository {
  readonly saved: NewFile[] = [];
  override save(file: NewFile): Promise<void> {
    this.saved.push(file);
    return super.save(file);
  }
}

describe("#1356: what an offloaded file is saved with", () => {
  it("the filename and the policy's ttl only when there are some", async () => {
    const store = new RecordingStore(new InMemoryDatabase());
    const named = fileOf(MAX_INLINE_FILE_BYTES + 1, 1, "scan.pdf");
    const bare = fileOf(MAX_INLINE_FILE_BYTES + 1, 2);

    await offloadedInlineFiles([named, bare], { store, tenantId: "t", ownerId: "o", now: NOW });
    await offloadedInlineFiles([fileOf(MAX_INLINE_FILE_BYTES + 1, 3, "x.pdf")], {
      store,
      tenantId: "t",
      ownerId: "o",
      now: NOW,
      ttl: hours(2),
    });

    const [first, second, third] = store.saved;
    expect(first?.filename).toBe("scan.pdf");
    expect("filename" in (second ?? {})).toBe(false);
    expect("ttl" in (first ?? {})).toBe(false);
    expect(third?.ttl).toBe(hours(2));
    expect(first?.createdAt).toEqual(NOW);
  });

  it("a claimed digest that is no digest, or is another file's, is refused with nothing saved", async () => {
    const store = new RecordingStore(new InMemoryDatabase());
    for (const claimed of ["A".repeat(64), "f".repeat(64), "short"]) {
      const file = fileOf(MAX_INLINE_FILE_BYTES + 1, 1);
      file.sha256 = claimed;
      await expect(
        offloadedInlineFiles([file], { store, tenantId: "t", ownerId: "o", now: NOW }),
      ).rejects.toBeInstanceOf(FileError.Unavailable);
    }
    expect(store.saved).toEqual([]);
  });

  it("nothing is touched when nothing leaves", async () => {
    const store = new RecordingStore(new InMemoryDatabase());
    const small = fileOf(10, 1);

    await offloadedInlineFiles([small], { store, tenantId: "t", ownerId: "o", now: NOW });

    expect(store.saved).toEqual([]);
    expect(small.inline).toBeDefined();
  });
});
