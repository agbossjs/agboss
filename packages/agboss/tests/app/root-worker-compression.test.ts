/**
 * #1689 (#1661 part 2): `@DatabaseStorage({ compression })` compresses the payload of a queued root (`app.enqueue`) before it is
 * sealed (`compress → encrypt`), and the worker that claims the row runs the very input that was queued — byte for byte. A
 * payload under the codec's `minBytes` is stored exactly as before (plain JSON, or sealed JSON). Sealed and plain, in-memory
 * stores and SQLite.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, vi } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { Compression } from "../../src/storage/zlib-codecs.js";
import { replyWith, testWith } from "../../src/testing/index.js";
import { kilobytes } from "../../src/units/index.js";
import {
  COMPRESSED_ROOT_IDEMPOTENCY_VARIABLE,
  COMPRESSED_ROOT_PII_VARIABLE,
  compressingJobSearchApplication,
} from "./fixtures/root-worker.fixture.js";
import {
  Searcher,
  SearchStart,
  seen,
  ShortlistDto,
  resetSeen,
} from "./fixtures/run-input.workflow.js";

beforeAll(() => {
  vi.stubEnv(COMPRESSED_ROOT_PII_VARIABLE, "root-compression-pii-key");
  vi.stubEnv(COMPRESSED_ROOT_IDEMPOTENCY_VARIABLE, "root-compression-idempotency-key");
});
afterAll(() => {
  vi.unstubAllEnvs();
});
beforeEach(resetSeen);

const INSTANCES = [{ role: ExecutionRole.Ingress }, { role: ExecutionRole.Worker }] as const;

/** A text of 40 KB with every kind of character, repetitive enough to shrink and never the same twice in a row. */
const BIG_TEXT = Array.from(
  { length: 1_000 },
  (_, index) => `line ${String(index)}: Привет, мир — € "quoted" \\ back\u0000slash\n`,
).join("");

for (const on of ["memory", "sqlite"] as const) {
  for (const isSealed of [false, true]) {
    // an application of its own for each test: SQLite's in-memory file and the id generator are shared by the tests of one
    const appOf = () =>
      testWith(
        compressingJobSearchApplication({
          on,
          isSealed,
          compression: Compression.zstd({ minBytes: kilobytes(1) }),
        }),
        { storage: "listed", instances: INSTANCES },
      );

    describe(`#1689: a compressed root-queue payload: ${on} stores, ${isSealed ? "sealed" : "plain"}`, () => {
      appOf()(
        "the row holds a smaller payload than the JSON, and the worker runs the exact input that was queued",
        async ({ apps, mockModel }) => {
          mockModel(Searcher).thenReturn(replyWith(ShortlistDto, { text: "done" }));
          const [ingress, worker] = apps;
          if (ingress === undefined || worker === undefined) throw new Error("two instances");
          const input = { text: BIG_TEXT, limit: 3 };

          const queued = await ingress.enqueue(SearchStart, input as never);

          const queue = ingress.resolve(RootExecutionQueueRepository);
          const row = await queue.findByTenantIdAndExecutionId("default", queued.executionId);
          const stored = row?.payload ?? "";
          expect(stored.length).toBeGreaterThan(0);
          // the JSON of the input alone is 40 KB: what the row holds is a fraction of it, and plain it is the codec's envelope
          expect(stored.length).toBeLessThan(BIG_TEXT.length / 4);
          if (!isSealed) expect(stored.startsWith("agboss:cmp:v1:zstd:")).toBe(true);
          else expect(stored.startsWith("{")).toBe(false);
          expect(stored).not.toContain("Привет");

          // the row is queued before the worker starts, so its first look claims it: no time has to pass. A jump longer than the
          // lease (30 s) while the root runs would freeze its holder, and the root would wait `running` for a sweep that never comes
          await worker.ready();
          const records = worker.resolve(ExecutionRecordRepository);
          await expect
            .poll(
              async () =>
                (await records.findByTenantIdAndRunId("default", queued.executionId))?.status,
              { timeout: 8000 },
            )
            .toBe("answered");
          expect(seen.actions).toHaveLength(1);
          expect(seen.actions[0]).toMatchObject({ text: BIG_TEXT, limit: 3 });
          expect((seen.actions[0] as { text: string }).text === BIG_TEXT).toBe(true);
        },
      );

      appOf()(
        "a payload under minBytes is stored as it was before compression existed",
        async ({ apps }) => {
          const [ingress] = apps;
          if (ingress === undefined) throw new Error("an instance");

          const queued = await ingress.enqueue(SearchStart, { text: "find", limit: 3 } as never);

          const row = await ingress
            .resolve(RootExecutionQueueRepository)
            .findByTenantIdAndExecutionId("default", queued.executionId);
          const stored = row?.payload ?? "";
          if (!isSealed) expect(JSON.parse(stored)).toMatchObject({ input: { text: "find" } });
          else expect(stored.startsWith("agboss")).toBe(false);
        },
      );
    });
  }
}
