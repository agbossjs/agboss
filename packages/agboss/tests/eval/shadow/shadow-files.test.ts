/**
 * #1683 AC1 — the files of a kept execution in a shadow replay: the stubs a record's `RedactedFile`s become (the bytes of
 * their media type that its checks accept, a picture `sharp` decodes, one stub per kept file), the remap of the kept
 * transcriptions to the stubs' digests, and a replay of a kept multimodal execution through the candidate: the candidate is
 * given the stubs, a kept transcription is not paid for again, and one the candidate asks another model for is.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isOfMediaType } from "../../../src/a2a/files/a2a-media-check.js";
import {
  FilePayloadSource,
  redactedFileOf,
  type RedactedFile,
} from "../../../src/dto/standard/file.js";
import {
  isRedactedFile,
  seedStoredStubs,
  ShadowFileStubs,
  ShadowTranscripts,
} from "../../../src/eval/shadow/shadow-files.js";
import { stubBytesForMediaType } from "../../../src/eval/shadow/shadow-file-bytes.js";
import { InMemoryFileRepository } from "../../../src/infrastructure/in-memory-file.repository.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { ExecutionStatus } from "../../../src/index.js";
import { historyRecordsOf, openExecutionHistory } from "../../../src/internal.js";
import { executionHistoryRecordOfJson } from "../../../src/stores/index.js";
import type { ExecutionHistoryRecord } from "../../../src/stores/index.js";
import { createTestAppWith } from "../../../src/testing/create-app-with.js";
import { SpendMeter } from "../../../src/eval/run/spend-meter.js";
import { shadowReplay } from "../../../src/eval/shadow/shadow-replay.js";
import { ShadowDivergenceKind } from "../../../src/eval/shadow/shadow-kinds.js";
import { usd } from "../../../src/units/index.js";
import { execute } from "../../helpers/flow.js";
import { filesApplicationOf, filesWorld } from "./fixtures/files.application.js";

const sha = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const redacted = (
  mediaType: string,
  text: string,
  source = FilePayloadSource.Stored,
): RedactedFile => ({
  mediaType,
  filename: `${text}.bin`,
  sizeBytes: 1_000_000,
  sha256: sha(Buffer.from(text)),
  source,
});

const MEDIA_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "application/pdf",
  "audio/mpeg",
  "audio/wav",
  "audio/ogg",
  "audio/flac",
  "audio/aac",
  "audio/mp4",
  "video/mp4",
  "video/quicktime",
  "video/webm",
  "text/plain",
  "text/csv",
  "application/json",
  "application/x-unknown",
];

describe("#1683 AC1: the stub of a kept file", () => {
  it.each(MEDIA_TYPES)(
    "AC1: %s: bytes its media check accepts, one seed one stub, two seeds two",
    (type) => {
      const one = stubBytesForMediaType(type, "seed-one");

      expect(isOfMediaType(type, one)).toBe(true);
      expect(one.byteLength).toBeLessThan(2000);
      expect(sha(stubBytesForMediaType(type, "seed-one"))).toBe(sha(one));
      expect(sha(stubBytesForMediaType(type, "seed-two"))).not.toBe(sha(one));
    },
  );

  it.each(["image/png", "image/jpeg", "image/webp", "image/gif"])(
    "AC1: %s: a 1x1 picture sharp decodes",
    async (type) => {
      for (const seed of ["a", "b".repeat(300)]) {
        const meta = await sharp(Buffer.from(stubBytesForMediaType(type, seed))).metadata();
        expect([meta.width, meta.height]).toEqual([1, 1]);
      }
    },
  );

  it("AC1: the signatures are the ones the media types are known by", () => {
    const head = (type: string): string =>
      Buffer.from(stubBytesForMediaType(type, "s")).subarray(0, 12).toString("latin1");

    expect(head("image/png")).toContain("PNG");
    expect(head("image/gif")).toMatch(/^GIF89a/u);
    expect(head("image/webp")).toMatch(/^RIFF....WEBP/su);
    expect(head("application/pdf")).toMatch(/^%PDF-1\.4/u);
    expect(head("audio/mpeg")).toMatch(/^ID3/u);
    expect(head("audio/ogg")).toMatch(/^OggS/u);
    expect(head("video/mp4")).toMatch(/^....ftypisom/su);
    expect(stubBytesForMediaType("image/jpeg", "s").subarray(0, 3)).toEqual(
      Uint8Array.from([0xff, 0xd8, 0xff]),
    );
  });

  it("AC1: a media type with parameters is read by its essence", () => {
    expect(
      isOfMediaType("application/pdf", stubBytesForMediaType("Application/PDF; x=1", "s")),
    ).toBe(true);
  });
});

describe("#1683 AC1: a record's files", () => {
  it("AC1: isRedactedFile is a descriptor of no source and with a kind of place", () => {
    const file = redacted("image/png", "a");

    expect(isRedactedFile(file)).toBe(true);
    expect(isRedactedFile({ ...file, fileId: "x" })).toBe(false);
    expect(isRedactedFile({ ...file, inline: "AAAA" })).toBe(false);
    expect(isRedactedFile({ ...file, url: "https://x" })).toBe(false);
    expect(isRedactedFile({ ...file, source: "nowhere" })).toBe(false);
    expect(isRedactedFile({ mediaType: "image/png" })).toBe(false);
    expect(isRedactedFile(null)).toBe(false);
  });

  it("AC1: every file in a value becomes an inline FileDto of its stub, whatever it was; the rest stays", () => {
    const stubs = new ShadowFileStubs("acme");
    const png = redacted("image/png", "a", FilePayloadSource.Stored);
    const pdf = redacted("application/pdf", "b", FilePayloadSource.Url);
    const input = { note: "n", files: [png, { nested: pdf }], again: png };

    const out = stubs.rehydrated(input) as typeof input & {
      readonly files: readonly [
        Record<string, unknown>,
        { readonly nested: Record<string, unknown> },
      ];
    };

    expect(out.note).toBe("n");
    const first = out.files[0];
    const bytes = Buffer.from(String(first.inline), "base64");
    expect(isOfMediaType("image/png", bytes)).toBe(true);
    expect(first).toMatchObject({
      mediaType: "image/png",
      filename: "a.bin",
      sizeBytes: bytes.byteLength,
      sha256: sha(bytes),
    });
    expect(first).not.toHaveProperty("source");
    expect(out.again).toEqual(first);
    expect(
      isOfMediaType("application/pdf", Buffer.from(String(out.files[1].nested.inline), "base64")),
    ).toBe(true);
  });

  it("AC1: no padding: a stub is never the size production held", () => {
    const [out] = [
      new ShadowFileStubs("acme").rehydrated(redacted("image/png", "a")),
    ] as unknown as [{ sizeBytes: number }];

    expect(out.sizeBytes).toBeLessThan(1000);
  });

  it("AC1: two different files are two stubs, one file two names for it is one, another tenant's is another", () => {
    const stubs = new ShadowFileStubs("acme");
    const a = redacted("image/png", "a");
    const b = redacted("image/png", "b");
    const shaOf = (file: RedactedFile): unknown =>
      (stubs.rehydrated(file) as unknown as { sha256: string }).sha256;

    expect(shaOf(a)).not.toBe(shaOf(b));
    expect(shaOf({ ...a })).toBe(shaOf(a));
    expect(new ShadowFileStubs("other").stubOf(a).sha256).not.toBe(stubs.stubOf(a).sha256);
  });

  it("AC1: a file with no digest is told apart by its metadata", () => {
    const stubs = new ShadowFileStubs("acme");
    const noSha = (name: string): RedactedFile => ({
      mediaType: "image/png",
      filename: name,
      source: FilePayloadSource.Url,
    });

    expect(stubs.stubOf(noSha("x")).sha256).toBe(stubs.stubOf(noSha("x")).sha256);
    expect(stubs.stubOf(noSha("x")).sha256).not.toBe(stubs.stubOf(noSha("y")).sha256);
  });

  it("AC1: a file of an earlier turn is a stored file of that turn's execution; an inline one is left as it is", () => {
    const stubs = new ShadowFileStubs("acme");
    const stored = redacted("application/pdf", "p");
    const inline = redacted("image/png", "i", FilePayloadSource.Inline);

    const turn = stubs.rehydratedTurn({ stored, inline }, "exec-1") as unknown as {
      stored: Record<string, unknown>;
      inline: unknown;
    };

    expect(turn.inline).toEqual(inline);
    expect(turn.stored).toMatchObject({
      mediaType: "application/pdf",
      sha256: stubs.stubOf(stored).sha256,
      fileId: expect.any(String),
    });
    expect(turn.stored).not.toHaveProperty("inline");
    expect(stubs.stored).toEqual([
      { fileId: turn.stored.fileId, ownerId: "exec-1", stub: stubs.stubOf(stored) },
    ]);
  });

  it("AC1: seeded stored stubs are read back under their owner, with the digest of their bytes", async () => {
    const stubs = new ShadowFileStubs("acme");
    const file = stubs.rehydratedTurn(redacted("application/pdf", "p"), "exec-1") as unknown as {
      fileId: string;
    };
    const repository = new InMemoryFileRepository(new InMemoryDatabase());

    await seedStoredStubs(repository, { tenantId: "acme", now: new Date(0) }, stubs.stored);

    const key = { tenantId: "acme", fileId: file.fileId };
    const meta = await repository.findMetadata(key);
    const bytes = await repository.findBytes(key);
    expect(meta).toMatchObject({
      ownerId: "exec-1",
      mediaType: "application/pdf",
      sha256: sha(bytes ?? new Uint8Array()),
    });
    expect(isOfMediaType("application/pdf", bytes ?? new Uint8Array())).toBe(true);
  });

  it("AC1: kept transcriptions move to the digest of the stub; a key of a file never met stays", () => {
    const stubs = new ShadowFileStubs("acme");
    const file = redacted("image/png", "a");
    const original = file.sha256 ?? "";
    stubs.rehydrated({ file });

    const remapped = stubs.remappedTranscripts({
      [`${original}:ModelFileTranscriber:local/vision:inherited:abc`]: "text",
      [`${"f".repeat(64)}:ModelFileTranscriber:m:inherited:`]: "other",
      "odd-key": "kept",
    });

    const stub = stubs.stubOf(file).sha256;
    expect(remapped).toEqual({
      [`${stub}:ModelFileTranscriber:local/vision:inherited:abc`]: "text",
      [`${"f".repeat(64)}:ModelFileTranscriber:m:inherited:`]: "other",
      "odd-key": "kept",
    });
  });

  it("AC1: a transcription is found by the stub's digest and the transcriber the key names", () => {
    const found = new ShadowTranscripts({
      "aa:ModelFileTranscriber:m1:inherited:": "one",
      "bb:Ocr:x": "two",
    });

    expect(found.find("aa", "ModelFileTranscriber:m1:")).toBe("one");
    expect(found.find("aa", "ModelFileTranscriber:m2:")).toBeUndefined();
    expect(found.find("bb", "Ocr:")).toBe("two");
    expect(found.find("cc", "Ocr:")).toBeUndefined();
  });
});

describe("#1683 AC1: a kept multimodal execution replayed", () => {
  let dir = "";
  let kept: ExecutionHistoryRecord[] = [];
  const picture = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from("production-picture"),
  ]);
  const document = Buffer.from("%PDF-1.7 production-document");
  const file = (bytes: Buffer, mediaType: string, filename: string) => ({
    mediaType,
    filename,
    inline: bytes.toString("base64"),
    sha256: sha(bytes),
    sizeBytes: bytes.byteLength,
  });
  const envOf = (): NodeJS.ProcessEnv => ({
    AGBOSS_SQLITE_TEST_PATH: join(dir, "production.db"),
    AGBOSS_SQLITE_TEST_IDEMPOTENCY: "files-replay-test-idempotency-secret-0123456789",
  });

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "agboss-shadow-files-"));
    const { FilesApplication, FilesStart } = filesApplicationOf();
    const app = await createTestAppWith(FilesApplication, {
      processEnv: envOf(),
      handleSignals: false,
    });
    try {
      const input = {
        picture: file(picture, "image/png", "p.png"),
        document: file(document, "application/pdf", "d.pdf"),
      };
      const output = await execute(app, FilesStart, input, { tenant: { tenantId: "acme" } });
      expect(output.status).toBe(ExecutionStatus.Finished);
      // production transcribed both files: what a replay must not pay for again
      expect(filesWorld.transcriptions).toBe(2);
    } finally {
      await app.close();
    }
    const opened = await openExecutionHistory(FilesApplication, { processEnv: envOf() });
    const out = join(dir, "traces.jsonl");
    try {
      const records: ExecutionHistoryRecord[] = [];
      const reading = { from: new Date(0), to: new Date("9999-01-01"), tenantId: "acme" };
      for await (const record of historyRecordsOf(opened.history, reading)) records.push(record);
      writeFileSync(out, records.map((record) => `${JSON.stringify(record)}\n`).join(""));
    } finally {
      await opened.close();
    }
    kept = readFileSync(out, "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => executionHistoryRecordOfJson(JSON.parse(line)));
  }, 60_000);

  afterAll(() => {
    filesWorld.parts = [];
  });

  const replayedOn = async (transcriptionModel: string) => {
    filesWorld.parts = [];
    filesWorld.transcriptions = 0;
    const { FilesApplication } = filesApplicationOf(transcriptionModel);
    const run = await shadowReplay({
      application: FilesApplication,
      build: { processEnv: envOf() },
      records: kept,
      limit: 10,
      sample: 1,
      concurrency: 1,
      meter: new SpendMeter({ maxSpendUsd: usd(10) }),
      saltOverride: undefined,
    });
    return run.replays;
  };

  it("AC1: the record keeps the files as RedactedFile and the transcriptions under the originals' digests", () => {
    const [record] = kept;
    const input = record?.input as { picture: unknown; document: unknown };

    expect(isRedactedFile(input.picture)).toBe(true);
    expect(JSON.stringify(record)).not.toContain(picture.toString("base64"));
    const keys = Object.keys(record?.fileTranscripts ?? {});
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.every((key) => key.startsWith(sha(picture)) || key.startsWith(sha(document)))).toBe(
      true,
    );
    expect(redactedFileOf(file(picture, "image/png", "p.png") as never).sha256).toBe(sha(picture));
  });

  it("AC1: the replay is matched; the candidate read stubs with the right signatures, none of the production bytes", async () => {
    const [replay] = await replayedOn("local/vision");

    expect(replay?.kind).toBe(ShadowDivergenceKind.Matched);
    const originals = new Set([sha(picture), sha(document)]);
    expect(filesWorld.parts.length).toBeGreaterThanOrEqual(2);
    expect(filesWorld.parts.some((part) => part.head.includes("PNG"))).toBe(true);
    expect(filesWorld.parts.some((part) => part.head.startsWith("%PDF-1.4"))).toBe(true);
    expect(filesWorld.parts.every((part) => !originals.has(part.sha256))).toBe(true);
  });

  it("AC1: a kept transcription is served from the record: no transcription is paid for again", async () => {
    await replayedOn("local/vision");

    expect(filesWorld.transcriptions).toBe(0);
  });

  it("AC1: a candidate that transcribes with another model transcribes the stubs itself", async () => {
    const [replay] = await replayedOn("local/other-vision");

    expect(replay?.kind).toBe(ShadowDivergenceKind.Matched);
    expect(filesWorld.transcriptions).toBe(2);
  });
});
