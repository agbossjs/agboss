/**
 * #1689 — a file saved long after its execution ended, when the sweep has let go of the completion of an execution that
 * kept no file: it is not erased, so the save is taken, and the file still goes in its time, on every store.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, vi } from "vitest";
import {
  Action,
  Application,
  FilePolicy,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Class,
} from "../../src/index.js";
import { WorkflowStartTextDto } from "../../src/dto/index.js";
import { secret } from "../../src/environments/index.js";
import { FileRepository } from "../../src/infrastructure/file.repository.js";
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import {
  InMemoryDatabaseStorage,
  InMemoryObjectDriver,
  LocalDiskDriver,
  ObjectStorage,
  S3Driver,
} from "../../src/storage/index.js";
import { fileOf } from "../../src/testing/contracts/file-contract-support.js";
import { testWith, type VirtualClock } from "../../src/testing/index.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days, hours, minutes, seconds, type Milliseconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute, onStart } from "../helpers/flow.js";
import {
  FakeS3,
  S3_BUCKET,
  S3_ENDPOINT,
  S3_KEYS,
  S3_REGION,
} from "../infrastructure/s3/fake-s3.js";

const directory = mkdtempSync(join(tmpdir(), "agboss-late-file-"));
const bucket = new FakeS3();
beforeAll(() => {
  vi.stubGlobal("fetch", bucket.fetcher);
  vi.stubEnv("LATE_FILE_S3_KEY", S3_KEYS.accessKeyId);
  vi.stubEnv("LATE_FILE_S3_SECRET", S3_KEYS.secretAccessKey);
});
beforeEach(() => {
  bucket.objects.clear();
  rmSync(directory, { recursive: true, force: true });
});
afterAll(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

@ObjectStorage({ driver: InMemoryObjectDriver() })
class MemoryFiles {}

@ObjectStorage({ driver: LocalDiskDriver({ directory }) })
class DiskFiles {}

@ObjectStorage({
  driver: S3Driver({
    bucket: S3_BUCKET,
    region: S3_REGION,
    endpoint: S3_ENDPOINT,
    accessKeyId: secret("LATE_FILE_S3_KEY"),
    secretAccessKey: secret("LATE_FILE_S3_SECRET"),
  }),
})
class BucketFiles {}

@WorkflowStart({
  name: "late-file-workflow-start",
  description: "Starts",
  input: WorkflowStartTextDto,
})
class LateFileStart {}
@WorkflowFinish({
  name: "late-file-workflow-finish",
  description: "Ends",
  output: WorkflowStartTextDto,
})
class LateFileFinish {}
@Action({
  name: "late-file-action",
  description: "Does nothing",
  timeout: seconds(30),
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
})
class LateFileAction {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}
@FilePolicy({ name: "late-file-forever-policy", ttl: Ttl.Forever })
class ForeverPolicy {}

const settings = {
  name: "late-file-workflow",
  version: "1.0.0",
  runTtl: days(30),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 1000 } },
  flow: [onStart(LateFileStart).toAction(LateFileAction).toFinish(LateFileFinish)],
} as const;
@Workflow(settings)
class DayWorkflow {}
@Workflow({ ...settings, filePolicy: ForeverPolicy })
class ForeverWorkflow {}

const parts = (workflow: Class) => ({
  version: "1.0.0",
  modelProvider: TestModelProvider,
  workflows: [workflow],
  budgets: TEST_BUDGETS,
});

@Application({
  name: "late-file-memory-application",
  ...parts(DayWorkflow),
  storage: { database: InMemoryDatabaseStorage, objects: MemoryFiles },
})
class MemoryApplication {}
@Application({
  name: "late-file-disk-application",
  ...parts(ForeverWorkflow),
  storage: { database: InMemoryDatabaseStorage, objects: DiskFiles },
})
class DiskApplication {}
@Application({
  name: "late-file-bucket-application",
  ...parts(ForeverWorkflow),
  storage: { database: InMemoryDatabaseStorage, objects: BucketFiles },
})
class BucketApplication {}

describe.each([
  ["in memory, by its workflow's 24 hours", MemoryApplication, undefined],
  ["on a disk, files kept for ever, by its own ttl", DiskApplication, hours(24)],
  ["in a bucket, files kept for ever, by its own ttl", BucketApplication, hours(24)],
] as readonly (readonly [string, Class, Milliseconds | undefined])[])(
  "a late file %s",
  (_name, application, ttl) => {
    const test = testWith(application, {
      storage: "listed",
      allowNetwork: [new URL(S3_ENDPOINT).host],
    });

    /**
     * A whole sweep of the files, begun after the call: the removals run beside the looks, so a second orphan, saved when the
     * first was gone, is gone too only by a sweep that began after the first one's.
     */
    const swept = async (files: FileRepository, clock: VirtualClock) => {
      for (const ownerId of ["nobody", "nobody-else"]) {
        const orphan = fileOf({
          ownerId,
          fileId: `${ownerId}.${String(clock.now().getTime())}`,
          createdAt: new Date(clock.now().getTime() - hours(1)),
        });
        await files.save(orphan);
        await vi.waitFor(async () => {
          await clock.advance(SWEEP_EVERY);
          expect(await files.findMetadata(orphan)).toBeUndefined();
        });
      }
    };

    test("is taken two days after the end, stays for its time and goes after it", async ({
      app,
      clock,
    }) => {
      const { executionId } = await execute(app, LateFileStart, { text: "go" });
      const files = app.resolve(FileRepository);
      await clock.advance(days(2));
      await swept(files, clock);
      const file = fileOf({
        ownerId: executionId,
        fileId: `${executionId}.late`,
        createdAt: clock.now(),
        ...(ttl !== undefined && { ttl }),
      });
      await files.save(file);

      // past the age of an orphan, and most of its own time
      await clock.advance(minutes(31));
      await swept(files, clock);
      await clock.advance(hours(20));
      await swept(files, clock);
      const isKept = (await files.findMetadata(file)) !== undefined;
      await clock.advance(hours(5));
      await swept(files, clock);

      expect(isKept).toBe(true);
      expect(await files.findMetadata(file)).toBeUndefined();
    });
  },
);
