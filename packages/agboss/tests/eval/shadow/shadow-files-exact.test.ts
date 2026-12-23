/**
 * #1683 AC1 — the stubs of kept files, exactly: the bytes of each media type are pinned by their digest (a replay's
 * stub must be the same bytes in every version, or a kept transcription's remap and every digest in a record moves), the
 * identity of a kept file (its digest, else its metadata), the ids of the stored stubs, and the walk's depth.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { FilePayloadSource, type RedactedFile } from "../../../src/dto/standard/file.js";
import { stubBytesForMediaType } from "../../../src/eval/shadow/shadow-file-bytes.js";
import {
  isRedactedFile,
  seedStoredStubs,
  ShadowFileStubs,
  ShadowTranscripts,
} from "../../../src/eval/shadow/shadow-files.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { InMemoryFileRepository } from "../../../src/infrastructure/in-memory-file.repository.js";

const digest = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** The first 16 hex digits of the digest of each type's stub of the seeds `seed-even` and `seed-odd1`. */
const PINNED: readonly (readonly [string, string, string])[] = [
  ["image/png", "seed-even", "8cb7b59b9b4b7df9"],
  ["image/png", "seed-odd1", "3a24cf2a6e32d4e7"],
  ["image/jpeg", "seed-even", "b4e43d64d0ebbb98"],
  ["image/jpeg", "seed-odd1", "40d7fe7e6502b37f"],
  ["image/webp", "seed-even", "7c6b305f6fe2061a"],
  ["image/webp", "seed-odd1", "97508ab1714bc416"],
  ["image/gif", "seed-even", "48a0ec2215b847d7"],
  ["image/gif", "seed-odd1", "96d6728e4f97478e"],
  ["application/pdf", "seed-even", "7f5496fdfd27e475"],
  ["application/pdf", "seed-odd1", "51a8cc7445605668"],
  ["audio/mpeg", "seed-even", "af3ddd85fc754ef9"],
  ["audio/mpeg", "seed-odd1", "eb06d7954e424d72"],
  ["audio/mp3", "seed-even", "af3ddd85fc754ef9"],
  ["audio/mp3", "seed-odd1", "eb06d7954e424d72"],
  ["audio/wav", "seed-even", "96f7ccfe002b0893"],
  ["audio/wav", "seed-odd1", "dc77210a89d9a37b"],
  ["audio/x-wav", "seed-even", "96f7ccfe002b0893"],
  ["audio/x-wav", "seed-odd1", "dc77210a89d9a37b"],
  ["audio/ogg", "seed-even", "291ed23d56853c47"],
  ["audio/ogg", "seed-odd1", "1a6a48218cd3d6fd"],
  ["audio/flac", "seed-even", "8a6b1c2d41879b41"],
  ["audio/flac", "seed-odd1", "86be99e3d3aad988"],
  ["audio/aac", "seed-even", "18d1bfa7e235d729"],
  ["audio/aac", "seed-odd1", "ce449849946098d0"],
  ["audio/mp4", "seed-even", "76a273b37025f8af"],
  ["audio/mp4", "seed-odd1", "a22b97d3fafdae60"],
  ["audio/m4a", "seed-even", "76a273b37025f8af"],
  ["audio/m4a", "seed-odd1", "a22b97d3fafdae60"],
  ["video/mp4", "seed-even", "a7d6ffec990ee2ff"],
  ["video/mp4", "seed-odd1", "d244fda4242c26f4"],
  ["video/quicktime", "seed-even", "c8722258d5cf60cd"],
  ["video/quicktime", "seed-odd1", "6b8221b525b32f46"],
  ["video/webm", "seed-even", "f24662faa3ee9aab"],
  ["video/webm", "seed-odd1", "35317394df6bc116"],
  ["video/x-matroska", "seed-even", "f24662faa3ee9aab"],
  ["video/x-matroska", "seed-odd1", "35317394df6bc116"],
  ["application/json", "seed-even", "a9a3fcdc54b10991"],
  ["application/json", "seed-odd1", "e71cb1cbccbffcb5"],
  ["text/plain", "seed-even", "4b2513edc9157021"],
  ["text/plain", "seed-odd1", "0ae996e921e020a7"],
];

describe("#1683 AC1: the bytes of a stub are the same in every version", () => {
  it.each(PINNED)("AC1: %s of %s", (type, seed, pinned) => {
    expect(digest(stubBytesForMediaType(type, seed)).slice(0, 16)).toBe(pinned);
  });
});

const file = (over: Partial<RedactedFile> = {}): RedactedFile => ({
  mediaType: "image/png",
  source: FilePayloadSource.Stored,
  ...over,
});

describe("#1683 AC1: a WebP stub's chunks are even", () => {
  it.each(["a", "ab", "abc", "abcd", "abcde"])("AC1: the seed %s", (seed) => {
    const bytes = Buffer.from(stubBytesForMediaType("image/webp", seed));

    const junk = bytes.indexOf("JUNK");
    expect(bytes.readUInt32LE(4)).toBe(bytes.byteLength - 8);
    expect(bytes.readUInt32LE(junk + 4)).toBe(seed.length);
    expect(bytes.byteLength % 2).toBe(0);
    expect(bytes.byteLength).toBe(junk + 8 + seed.length + (seed.length % 2));
  });
});

describe("#1683 AC1: one kept file is one stub", () => {
  it("AC1: the same file is the same stub object, asked again", () => {
    const stubs = new ShadowFileStubs("acme");

    expect(stubs.stubOf(file({ sha256: "a".repeat(64) }))).toBe(
      stubs.stubOf(file({ sha256: "a".repeat(64) })),
    );
  });

  it("AC1: the seed of a stub is 32 hex digits made of the tenant and the identity", () => {
    const stubs = new ShadowFileStubs("acme");
    const stub = stubs.stubOf(file({ sha256: "a".repeat(64) }));
    const bytes = Buffer.from(stub.bytes);
    const at = bytes.indexOf("tEXt");

    const length = bytes.readUInt32BE(at - 4);
    const seed = bytes.subarray(at + 4 + "stub\u0000".length, at + 4 + length).toString("latin1");
    expect(seed).toMatch(/^[0-9a-f]{32}$/u);
    expect(seed).toBe(digest(Buffer.from(`acme\u0000${"a".repeat(64)}`)).slice(0, 32));
  });

  it("AC1: a file of no digest is told apart by its size, its name and its type", () => {
    const stubs = new ShadowFileStubs("acme");
    const shaOf = (over: Partial<RedactedFile>): string => stubs.stubOf(file(over)).sha256;

    const base = shaOf({ filename: "x", sizeBytes: 1 });
    expect(shaOf({ filename: "x", sizeBytes: 2 })).not.toBe(base);
    expect(shaOf({ filename: "y", sizeBytes: 1 })).not.toBe(base);
    expect(shaOf({ filename: "x" })).not.toBe(base);
    expect(shaOf({ sizeBytes: 1 })).not.toBe(base);
    expect(shaOf({ filename: "x", sizeBytes: 1, mediaType: "image/gif" })).not.toBe(base);
    expect(shaOf({ filename: "x", sizeBytes: 1 })).toBe(base);
  });

  it("AC1: one digest under two names is two stubs of the same bytes, each with its own name", () => {
    const stubs = new ShadowFileStubs("acme");
    const sha256 = "b".repeat(64);

    const one = stubs.stubOf(file({ sha256, filename: "one.png" }));
    const two = stubs.stubOf(file({ sha256, filename: "two.png" }));
    const none = stubs.stubOf(file({ sha256 }));

    expect([one.filename, two.filename, none.filename]).toEqual(["one.png", "two.png", undefined]);
    expect(two.sha256).toBe(one.sha256);
    expect(Object.hasOwn(none, "filename")).toBe(false);
  });

  it("AC1: a file with no name gives no name, inline and stored", () => {
    const stubs = new ShadowFileStubs("acme");
    const nameless = file({ sha256: "c".repeat(64) });

    expect(Object.hasOwn(stubs.inlineOf(nameless), "filename")).toBe(false);
    expect(Object.hasOwn(stubs.storedOf(nameless, "exec-1"), "filename")).toBe(false);
    expect(stubs.inlineOf(file({ sha256: "c".repeat(64), filename: "n.png" })).filename).toBe(
      "n.png",
    );
    expect(stubs.storedOf(file({ sha256: "c".repeat(64), filename: "n.png" }), "e").filename).toBe(
      "n.png",
    );
  });

  it("AC1: a stored stub's id is a prefix and 40 hex digits of its owner and its digest", () => {
    const stubs = new ShadowFileStubs("acme");
    const kept = file({ sha256: "d".repeat(64) });

    const id = (owner: string): string => String(stubs.storedOf(kept, owner).fileId);

    expect(id("exec-1")).toMatch(/^shadow-[0-9a-f]{40}$/u);
    expect(id("exec-1")).toBe(id("exec-1"));
    expect(id("exec-2")).not.toBe(id("exec-1"));
    expect(id("exec-1")).toBe(
      `shadow-${digest(Buffer.from(`exec-1\u0000${stubs.stubOf(kept).sha256}`)).slice(0, 40)}`,
    );
  });

  it("AC1: a file stored twice for one owner is held once, for two owners twice", () => {
    const stubs = new ShadowFileStubs("acme");
    const kept = file({ sha256: "e".repeat(64) });

    stubs.storedOf(kept, "exec-1");
    stubs.storedOf(kept, "exec-1");
    expect(stubs.stored).toHaveLength(1);
    stubs.storedOf(kept, "exec-2");
    expect(stubs.stored.map((one) => one.ownerId)).toEqual(["exec-1", "exec-2"]);
  });

  it("AC1: a transcription's key whose file was met moves to its stub; one of no colon stays", () => {
    const stubs = new ShadowFileStubs("acme");
    const met = file({ sha256: "f".repeat(64) });
    const stub = stubs.stubOf(met).sha256;

    expect(
      stubs.remappedTranscripts({ [`${"f".repeat(64)}:T:m`]: "t", ["f".repeat(64)]: "bare" }),
    ).toEqual({ [`${stub}:T:m`]: "t", ["f".repeat(64)]: "bare" });
  });

  it("AC1: a transcription is the first whose key starts with the digest and transcriber", () => {
    const found = new ShadowTranscripts({ "aa:One": "one", "aa:Two:x": "two" });

    expect(found.find("aa", "Two")).toBe("two");
    expect(found.find("aa", "Three")).toBeUndefined();
  });
});

describe("#1683 AC1: what is a kept file", () => {
  it("AC1: no media type is no file, whatever its source", () => {
    expect(isRedactedFile({ source: FilePayloadSource.Stored })).toBe(false);
    expect(isRedactedFile({ mediaType: 1, source: FilePayloadSource.Stored })).toBe(false);
    expect(isRedactedFile(file())).toBe(true);
  });
});

describe("#1683 AC1: the walk goes 64 levels deep", () => {
  const nested = (levels: number): unknown => {
    let value: unknown = file({ sha256: "a".repeat(64) });
    for (let at = 0; at < levels; at += 1) value = { in: value };
    return value;
  };
  const leaf = (value: unknown, levels: number): unknown => {
    let at = value;
    for (let step = 0; step < levels; step += 1) at = (at as { in: unknown }).in;
    return at;
  };

  it("AC1: a file 64 levels down is a stub, one 65 down is left as it was", () => {
    const stubs = new ShadowFileStubs("acme");

    expect(leaf(stubs.rehydrated(nested(64)), 64)).toHaveProperty("inline");
    expect(leaf(stubs.rehydrated(nested(65)), 65)).not.toHaveProperty("inline");
    expect(leaf(stubs.rehydrated(nested(65)), 65)).toHaveProperty("source");
  });

  it("AC1: a list is as deep as an object", () => {
    const stubs = new ShadowFileStubs("acme");
    let value: unknown = file({ sha256: "a".repeat(64) });
    for (let at = 0; at < 65; at += 1) value = [value];
    let out: unknown = stubs.rehydrated(value);
    for (let at = 0; at < 65; at += 1) out = (out as unknown[])[0];

    expect(out).toHaveProperty("source");
  });
});

describe("#1683 AC1: the stored stubs are seeded as they are", () => {
  it("AC1: a stub with a name keeps it; one without has none", async () => {
    const stubs = new ShadowFileStubs("acme");
    const named = stubs.storedOf(file({ sha256: "1".repeat(64), filename: "n.png" }), "exec-1");
    const nameless = stubs.storedOf(file({ sha256: "2".repeat(64) }), "exec-1");
    const repository = new InMemoryFileRepository(new InMemoryDatabase());

    await seedStoredStubs(repository, { tenantId: "acme", now: new Date(0) }, stubs.stored);

    const meta = async (id: unknown) =>
      repository.findMetadata({ tenantId: "acme", fileId: String(id) });
    expect((await meta(named.fileId))?.filename).toBe("n.png");
    expect(Object.hasOwn((await meta(nameless.fileId)) ?? {}, "filename")).toBe(false);
  });
});
