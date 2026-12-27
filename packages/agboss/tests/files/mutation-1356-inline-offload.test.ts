/**
 * #1356 (files-pii mutation shard): the inline offload's walk of a payload (how deep, in what), the
 * refusal before a write, the cleanup of a run that fails, and a tool's output offloaded under its frame.
 */
import { describe, expect, it } from "vitest";
import { ComponentOptions } from "../../src/components/component-options.js";
import { FileDto } from "../../src/dto/standard/file.js";
import { MAX_INLINE_FILE_BYTES } from "../../src/files/inline-cap.js";
import { FileError } from "../../src/core/error-families/remote-errors.js";
import {
  containerInlineFilesOf,
  inlineFilesOf,
  toolInlineFilesOf,
} from "../../src/files/inline-offload.js";
import { StagedFiles } from "../../src/files/staged-files.js";
import { runInFrame } from "../../src/flow/context/frame.js";
import { InlineFileRepository, type NewFile } from "../../src/infrastructure/file.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryFileRepository } from "../../src/infrastructure/in-memory-file.repository.js";
import { FileRepository } from "../../src/infrastructure/file.repository.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { FilePolicy } from "../../src/files/file-policy.js";
import { Workflow } from "../../src/flow/decorators/workflow.js";
import type { Class } from "../../src/components/injection.js";
import { hours, Ttl, days } from "../../src/units/index.js";
import { fileReviewFlow } from "../a2a/fixtures/files.application.js";
import { testFrame } from "../helpers/frame.js";
import { seconds } from "../../src/units/index.js";

const NOW = new Date("2026-01-05T09:00:00.000Z");
const big = (seed = 1): FileDto =>
  FileDto.fromBytes(new Uint8Array(MAX_INLINE_FILE_BYTES + 1).fill(seed), {
    mediaType: "application/pdf",
  });
const nested = (value: unknown, levels: number): unknown =>
  Array.from({ length: levels }).reduce<unknown>((inner) => [inner], value);

class RecordingStore extends InMemoryFileRepository {
  readonly saved: NewFile[] = [];
  readonly deleted: unknown[] = [];
  failOnSave: number | undefined;
  override save(file: NewFile): Promise<void> {
    this.saved.push(file);
    if (this.failOnSave === this.saved.length) return Promise.reject(new Error("store down"));
    return super.save(file);
  }
  override deleteByOwner(owner: { tenantId: string; ownerId: string }): Promise<void> {
    this.deleted.push(owner);
    return super.deleteByOwner(owner);
  }
}

const caps = (store: FileRepository) =>
  inlineFilesOf(() => store, new VirtualClock(NOW), undefined, ComponentOptions.none);

describe("#1356: the walk of a payload", () => {
  it("finds a file 64 levels down, not 65, in lists and in plain records alike", () => {
    const check = caps(new InlineFileRepository()).check;

    expect(() => {
      check(nested(big(), 64));
    }).toThrow(FileError.Refused);
    expect(() => {
      check(nested(big(), 65));
    }).not.toThrow();
    expect(() => {
      check({ a: { b: [{ c: big() }] } });
    }).toThrow(FileError.Refused);
  });

  it("a value that holds itself ends, and so do null, undefined and text in it", () => {
    const check = caps(new InlineFileRepository()).check;
    const loop: unknown[] = [null, undefined, "text", 5, () => 1];
    loop.push(loop);

    expect(() => {
      check(loop);
    }).not.toThrow();
    expect(() => {
      check([...loop.slice(0, 5), big()]);
    }).toThrow(FileError.Refused);
    expect(() => {
      check(null);
    }).not.toThrow();
    expect(() => {
      check("a text");
    }).not.toThrow();
  });

  it("check refuses at once and writes nothing; with a store it lets everything pass", async () => {
    const store = new RecordingStore(new InMemoryDatabase());

    expect(() => {
      caps(store).check(big());
    }).not.toThrow();
    expect(() => {
      caps(new InlineFileRepository()).check({ files: [big()] });
    }).toThrow(FileError.Refused);
    expect(store.saved).toEqual([]);
  });
});

describe("#1356: a new run that fails leaves no file of the run behind", () => {
  it("offloadNew deletes the owner's files and rethrows what failed; offload does not delete", async () => {
    const store = new RecordingStore(new InMemoryDatabase());
    store.failOnSave = 2;
    const site = { tenantId: "t", ownerId: "run-9" };

    await expect(caps(store).offloadNew([big(1), big(2)], site)).rejects.toThrow("store down");
    expect(store.deleted).toEqual([site]);

    const other = new RecordingStore(new InMemoryDatabase());
    other.failOnSave = 2;
    await expect(caps(other).offload([big(1), big(2)], site)).rejects.toThrow("store down");
    expect(other.deleted).toEqual([]);

    const fine = new RecordingStore(new InMemoryDatabase());
    await caps(fine).offloadNew([big(3)], site);
    expect(fine.deleted).toEqual([]);
    expect(fine.saved).toHaveLength(1);
  });
});

describe("#1356: a tool's output under the frame it runs in", () => {
  const container = (store: FileRepository) => ({
    get: <T>(token: Class<T>): T =>
      (token === (FileRepository as Class) ? store : ComponentOptions.none) as never,
  });

  /** The output held to the caps, as a call of a tool does: offloaded, then saved once it is cleared. */
  const offloading =
    (files: ReturnType<typeof toolInlineFilesOf>) =>
    async (output: unknown): Promise<void> => {
      const staged = new StagedFiles();
      files.check(output);
      await files.offload(output, staged);
      await staged.save();
    };

  it("is offloaded under the root execution and the clock given; no frame, nothing", async () => {
    const store = new RecordingStore(new InMemoryDatabase());
    const run = offloading(
      toolInlineFilesOf({ container: container(store), clock: new VirtualClock(NOW) }),
    );
    const frame = testFrame();
    const output = { scan: big() };

    await run(output);
    expect(store.saved).toEqual([]);
    expect(output.scan.inline).toBeDefined();

    await runInFrame(frame, () => run(output));
    expect(store.saved).toHaveLength(1);
    expect(store.saved[0]?.createdAt).toEqual(NOW);
    expect(store.saved[0]?.tenantId).toBe(frame.execution.tenant.tenantId);
    expect(output.scan.inline).toBeUndefined();
  });

  it("the check refuses a wrong digest under a frame, and changes and saves nothing", async () => {
    const store = new RecordingStore(new InMemoryDatabase());
    const files = toolInlineFilesOf({ container: container(store) });
    const wrong = Object.assign(big(), { sha256: "0".repeat(64) });
    const checked = big();

    files.check(wrong); // no execution: nothing is held to the caps
    await runInFrame(testFrame(), () => {
      expect(() => {
        files.check(wrong);
      }).toThrow(FileError.Unavailable);
      files.check(checked);
      return Promise.resolve();
    });

    expect(checked.inline).toBeDefined();
    expect(store.saved).toEqual([]);
  });

  it("what is offloaded is read from the staged files, and saved only when that is asked", async () => {
    const store = new RecordingStore(new InMemoryDatabase());
    const files = toolInlineFilesOf({ container: container(store) });
    const staged = new StagedFiles();
    const output = big();
    const frame = testFrame();

    await runInFrame(frame, () => files.offload(output, staged));

    const key = { tenantId: frame.execution.tenant.tenantId, fileId: output.fileId ?? "" };
    expect(store.saved).toEqual([]);
    expect((await staged.over(store).findMetadata(key))?.sha256).toBe(output.sha256);
    expect((await staged.over(store).findBytes(key))?.byteLength).toBe(output.sizeBytes);
    expect(await store.findMetadata(key)).toBeUndefined();

    await staged.save();
    await staged.save();
    expect(store.saved).toHaveLength(1);
    expect((await staged.over(store).findMetadata(key))?.sha256).toBe(output.sha256);
  });

  it("without a clock it reads the system's", async () => {
    const store = new RecordingStore(new InMemoryDatabase());
    const before = Date.now();

    await runInFrame(testFrame(), () =>
      offloading(toolInlineFilesOf({ container: container(store) }))(big()),
    );

    const at = store.saved[0]?.createdAt.getTime() ?? 0;
    expect(at).toBeGreaterThanOrEqual(before);
    expect(at).toBeLessThanOrEqual(Date.now());
  });

  it("containerInlineFilesOf reads FileRepository from the container", () => {
    const store = new RecordingStore(new InMemoryDatabase());
    const inline = new InlineFileRepository();

    expect(() => {
      containerInlineFilesOf(container(inline), new VirtualClock(NOW), undefined).check(big());
    }).toThrow(FileError.Refused);
    expect(() => {
      containerInlineFilesOf(container(store), new VirtualClock(NOW), undefined).check(big());
    }).not.toThrow();
  });
});

@FilePolicy({ ttl: Ttl.Forever })
class KeepForever {}
@FilePolicy({ ttl: hours(3) })
class KeepThree {}
@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(30) } },
  name: "keep-forever-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: fileReviewFlow,
  filePolicy: KeepForever,
})
class KeepForeverWorkflow {}
@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(30) } },
  name: "keep-three-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: fileReviewFlow,
  filePolicy: KeepThree,
})
class KeepThreeWorkflow {}

describe("#1356: the ttl an offloaded file is kept with", () => {
  it("a policy that keeps for ever gives the file no ttl of its own; a finite one gives its own", async () => {
    const forever = new RecordingStore(new InMemoryDatabase());
    const three = new RecordingStore(new InMemoryDatabase());
    const site = { tenantId: "t", ownerId: "o" };
    const over = (store: FileRepository, workflow: Class) =>
      inlineFilesOf(() => store, new VirtualClock(NOW), workflow, ComponentOptions.none);

    await over(forever, KeepForeverWorkflow).offload(big(), site);
    await over(three, KeepThreeWorkflow).offload(big(), site);

    expect("ttl" in (forever.saved[0] ?? {})).toBe(false);
    expect(three.saved[0]?.ttl).toBe(hours(3));
  });
});
