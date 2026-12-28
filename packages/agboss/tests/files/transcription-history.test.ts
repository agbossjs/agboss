/**
 * #899: a file of an earlier turn whose transcription is never whole does not fail, and bill, every later message
 * of its thread: it is shown as its descriptor, `(transcription incomplete)`, and one attempt is remembered — until
 * the file policy's `ttl` ends, the transcriber or its settings change, or the file is sent again.
 */
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { FileError } from "../../src/core/error-families/remote-errors.js";
import { resolvedFilesOf } from "../../src/files/file-settings.js";
import { DEFAULT_FILE_LIMITS } from "../../src/files/file-policy.js";
import { transcriptKeyOf } from "../../src/files/file-views.js";
import {
  sourceViewOf,
  TRANSCRIPTION_INCOMPLETE_CODE,
} from "../../src/files/incomplete-transcripts.js";
import type { FileBatch, FileRuntime } from "../../src/files/visit-files.js";
import { NO_REDACTION } from "./runtime-parts.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { kilobytes, megabytes, seconds } from "../../src/units/index.js";
import { FileTranscriber, type TranscriptionResult } from "../../src/files/file-transcriber.js";
import { FileSource, FileView, ModelFiles } from "../../src/files/model-files.js";
import { sha256Of } from "../../src/files/file-bytes.js";
import { Injectable } from "../../src/index.js";
import {
  IN_MEMORY_DATABASE,
  InMemoryDatabase,
} from "../../src/infrastructure/in-memory-database.js";
import { InMemoryFileRepository } from "../../src/infrastructure/in-memory-file.repository.js";
import { replyWith, testWith } from "../../src/testing/index.js";
import { bytes as byteSize, usd } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { logged, RecordingLogger, resetLogged } from "../helpers/log.js";
import { requestText } from "../pii/boundary.helpers.js";
import { PNG_BYTES, readerApplication } from "./reader.factory.js";

@Injectable({ deps: [IN_MEMORY_DATABASE] })
class KeptFiles extends InMemoryFileRepository {
  static last: KeptFiles | undefined;

  constructor(...args: ConstructorParameters<typeof InMemoryFileRepository>) {
    super(...args);
    KeptFiles.last = this;
  }
}

/** Reads a dollar's worth of each file, and never the whole of one until it is mended. */
@Injectable()
class HalfTranscriber extends FileTranscriber {
  static calls = 0;
  static isMended = false;

  transcribe(): Promise<TranscriptionResult> {
    HalfTranscriber.calls += 1;
    return Promise.resolve({
      text: "the text",
      cost: usd(1),
      ...(HalfTranscriber.isMended ? {} : { incomplete: "page 2 was filtered" }),
    });
  }
}

const reader = readerApplication({
  files: ModelFiles.of({ sources: [FileSource.History], views: [FileView.Transcription] }),
  providers: [KeptFiles, HalfTranscriber, RecordingLogger],
});
const test = testWith(reader.Application, { storage: "listed" });

const named = (fileId: string) => ({
  mediaType: "image/png",
  filename: "scan.png",
  fileId,
  sha256: sha256Of(PNG_BYTES),
  sizeBytes: PNG_BYTES.byteLength,
});
const keep = (ownerId: string, fileId: string) =>
  KeptFiles.last?.save({
    tenantId: "default",
    fileId,
    ownerId,
    mediaType: "image/png",
    filename: "scan.png",
    sha256: sha256Of(PNG_BYTES),
    sizeBytes: byteSize(PNG_BYTES.byteLength),
    createdAt: new Date(0),
    bytes: PNG_BYTES,
  });

describe("#899: a history file with no whole transcription", () => {
  afterEach(() => {
    HalfTranscriber.calls = 0;
    HalfTranscriber.isMended = false;
    resetLogged();
  });

  test("is shown as its descriptor, and paid for once in the thread", async ({
    app,
    mockModel,
  }) => {
    const agent = mockModel(reader.Agent).thenReturn(
      replyWith("1"),
      replyWith("2"),
      replyWith("3"),
    );
    const at = { threadId: "chat-1" };
    const first = await execute(app, reader.Start, { document: named("scan") }, at);
    await keep(first.executionId, "scan");

    const second = await execute(app, reader.Start, { document: named("scan") }, at);
    const third = await execute(app, reader.Start, { document: named("scan") }, at);

    expect(HalfTranscriber.calls).toBe(1);
    expect(second.spend.byCaller["files:transcriber"]).toBeCloseTo(1);
    expect(third.spend.byCaller["files:transcriber"]).toBeUndefined();
    for (const request of agent.requests.slice(1)) {
      expect(requestText(request)).toMatch(/scan\.png.*\(transcription incomplete\)/u);
      expect(requestText(request)).not.toContain("the text");
    }
    const warnings = logged.filter((entry) => entry.code === "files.transcription-incomplete");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toContain(
      ": a file of an earlier turn has no whole transcription (page 2 was filtered): its model reads the descriptor only",
    );
  });

  test("is tried again when it is sent again", async ({ app, mockModel }) => {
    const agent = mockModel(reader.Agent).thenReturn(
      replyWith("1"),
      replyWith("2"),
      replyWith("3"),
    );
    const at = { threadId: "chat-2" };
    const first = await execute(app, reader.Start, { document: named("one") }, at);
    await keep(first.executionId, "one");
    const second = await execute(app, reader.Start, { document: named("two") }, at);
    await keep(second.executionId, "two");
    HalfTranscriber.isMended = true;

    await execute(app, reader.Start, { document: named("two") }, at);

    expect(HalfTranscriber.calls).toBe(2);
    expect(requestText(agent.requests[2] ?? agent.onlyRequest)).toContain("the text");
  });
});

describe("#899: sourceViewOf mark storage and errors", () => {
  const content = {
    mediaType: "image/png",
    filename: "scan.png",
    bytes: PNG_BYTES,
    sha256: sha256Of(PNG_BYTES),
  };
  const makeBatch = (options: {
    store: InMemoryFileRepository;
    transcribe: FileRuntime["transcribe"];
    withLog?: boolean;
    warn?: (code: string, message: string) => void;
  }): { batch: FileBatch; runtime: FileRuntime } => {
    const runtime: FileRuntime = {
      agent: "history-agent",
      settings: resolvedFilesOf({
        agent: {},
        defaults: undefined,
        limits: DEFAULT_FILE_LIMITS,
        hasPiiPolicy: false,
      }),
      maxResultSize: kilobytes(8),
      ...(options.withLog === false
        ? {}
        : {
            log: {
              info: () => undefined,
              warn: options.warn ?? (() => undefined),
              error: () => undefined,
            },
          }),
      context: () => ({
        store: options.store,
        tenantId: "t",
        ownerId: "owner-1",
        signal: new AbortController().signal,
        clock: new VirtualClock(new Date(0)),
        transport: () => Promise.reject(new Error("no network")),
        allowedOrigins: [],
        fetchTimeout: seconds(1),
        maxFileSize: megabytes(1),
      }),
      transcribe: options.transcribe,
      transcriberKey: () => "tk",
      ...NO_REDACTION,
    };
    const batch: FileBatch = {
      runtime,
      files: [],
      tally: { count: 0, bytes: 0 },
      cache: {},
      first: 1,
      beforeModelCall: () => undefined,
      tallySpend: (records) => records,
    };
    return { batch, runtime };
  };

  it("saves the mark with the exact sha256-40 id and text/plain mediaType, tolerates Conflict, and works without a logger", async () => {
    const saved: Parameters<InMemoryFileRepository["save"]>[0][] = [];
    const store = new InMemoryFileRepository(new InMemoryDatabase());
    store.save = (file) => {
      saved.push(file);
      return Promise.reject(new FileError.Conflict({ fileId: file.fileId }));
    };
    const { batch, runtime } = makeBatch({
      store,
      withLog: false,
      transcribe: () => Promise.resolve({ text: "half", incomplete: "cut" }),
    });

    const result = await sourceViewOf(
      batch,
      { fromTurn: "turn-1", field: "document", producer: "history", descriptor: named("scan") },
      { content, view: FileView.Transcription, heading: "H" },
      {},
    );

    const expectedId = `transcription-incomplete-${createHash("sha256")
      .update(`turn-1|${transcriptKeyOf(runtime, content, "")}`)
      .digest("hex")
      .slice(0, 40)}`;
    expect(result).toEqual({
      pieces: [{ kind: "text", text: "H (transcription incomplete)" }],
      tokens: {},
    });
    expect(saved).toHaveLength(1);
    expect(saved[0]?.fileId).toBe(expectedId);
    expect(saved[0]?.mediaType).toBe("text/plain");
  });

  it("rethrows non-Conflict errors from store.save and non-TranscriptionIncomplete errors from viewOf", async () => {
    const saveFailure = new Error("disk full");
    const store = new InMemoryFileRepository(new InMemoryDatabase());
    store.save = () => Promise.reject(saveFailure);
    const conflictBatch = makeBatch({
      store,
      transcribe: () => Promise.resolve({ text: "half", incomplete: "cut" }),
    });
    await expect(
      sourceViewOf(
        conflictBatch.batch,
        { fromTurn: "turn-1", field: "document", producer: "history", descriptor: named("scan") },
        { content, view: FileView.Transcription, heading: "H" },
        {},
      ),
    ).rejects.toBe(saveFailure);

    const transcribeFailure = new Error("provider down");
    const errBatch = makeBatch({
      store: new InMemoryFileRepository(new InMemoryDatabase()),
      transcribe: () => Promise.reject(transcribeFailure),
    });
    await expect(
      sourceViewOf(
        errBatch.batch,
        { fromTurn: "turn-1", field: "document", producer: "history", descriptor: named("scan") },
        { content, view: FileView.Transcription, heading: "H" },
        {},
      ),
    ).rejects.toBe(transcribeFailure);
  });

  it("logs incomplete history transcriptions under files.transcription-incomplete", async () => {
    const warnings: { code: string; message: string }[] = [];
    const { batch } = makeBatch({
      store: new InMemoryFileRepository(new InMemoryDatabase()),
      transcribe: () => Promise.resolve({ text: "half", incomplete: "cut" }),
      warn: (code, message) => {
        warnings.push({ code, message });
      },
    });

    await sourceViewOf(
      batch,
      { fromTurn: "turn-1", field: "document", producer: "history", descriptor: named("scan") },
      { content, view: FileView.Transcription, heading: "H" },
      {},
    );

    expect(TRANSCRIPTION_INCOMPLETE_CODE).toBe("files.transcription-incomplete");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.code).toBe("files.transcription-incomplete");
  });
});
