/**
 * #899: a file of an earlier turn whose transcription is never whole does not fail, and bill, every later message
 * of its thread: it is shown as its descriptor, `(transcription incomplete)`, and one attempt is remembered — until
 * the file policy's `ttl` ends, the transcriber or its settings change, or the file is sent again.
 */
import { afterEach, describe, expect } from "vitest";
import { FileTranscriber, type TranscriptionResult } from "../../src/files/file-transcriber.js";
import { FileSource, FileView, ModelFiles } from "../../src/files/model-files.js";
import { sha256Of } from "../../src/files/file-bytes.js";
import { Injectable } from "../../src/index.js";
import { IN_MEMORY_DATABASE } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryFileRepository } from "../../src/infrastructure/in-memory-file.repository.js";
import { replyWith, testWith } from "../../src/testing/index.js";
import { bytes as byteSize, usd } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { RecordingLogger } from "../helpers/log.js";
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
