/**
 * #1471 — a search over random schedules of starts, queued roots, answers, idle sweeps, stalled instances and erasures by owner and by tenant,
 * on both built-in stores, with one question at the end of each: does any store hold a value of an erased tree after the report
 * said completed? The value itself is looked for: in every row of every store, and in the bytes of the SQLite file and its log.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import type { Class } from "../../src/components/injection.js";
import {
  ExecutionRecordRepository,
  InMemoryExecutionRecordRepository,
} from "../../src/infrastructure/execution-record.repository.js";
import {
  IN_MEMORY_DATABASE,
  type InMemoryDatabase,
} from "../../src/infrastructure/in-memory-database.js";
import { BaseCheckpointSaver } from "../../src/langchain-adapter/checkpoints.js";
import { callTool, replyWith, testWith, type TestApp } from "../../src/testing/index.js";
import { asFixture } from "../helpers/as-fixture.js";
import { inMemoryRowsOf } from "../infrastructure/contracts/in-memory-probe-world.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { KeptSqliteCheckoutApplication } from "./fixtures/kept-checkout.application.js";
import {
  Charge,
  Clerk,
  KeptCheckoutApplication,
  ReceiptDto,
  resetSeen,
} from "./fixtures/run-context.workflow.js";
import { ErasureSearch } from "./support/erasure-search.js";
import { isInFile, placesOf } from "./support/value-places.js";

const file = sqliteFilePerTest();
beforeEach(resetSeen);
afterEach(() => vi.restoreAllMocks());

/** More seeds for a search by hand: `SEARCH_SEEDS=2000 npx vitest run <this file>`. */
const MORE_SEEDS = Number(process.env.SEARCH_SEEDS ?? 0);
/** The 60 trials on a file take a loaded machine more than vitest's 20 s. */
const SEARCH_TIMEOUT = MORE_SEEDS === 0 ? 120_000 : 900_000;

/** The rows of the instance's database, and the checkpointer's own maps with their bytes as text. */
const inMemory = (app: TestApp): string => {
  const saver = app.resolve(BaseCheckpointSaver);
  // the database is behind a token, which the test app's `resolve` does not name in its type
  const database = app.resolve(asFixture<Class<InMemoryDatabase>>(IN_MEMORY_DATABASE));
  const records = app.resolve(ExecutionRecordRepository);
  if (!(records instanceof InMemoryExecutionRecordRepository)) throw new Error("not in memory");
  const bytesAsText = (_key: string, value: unknown): unknown =>
    Array.isArray(value) && value.length > 0 && value.every((one) => typeof one === "number")
      ? Buffer.from(value).toString("utf8")
      : value;
  return JSON.stringify([
    inMemoryRowsOf(database, records),
    ...["storage", "writes"].map((name) =>
      JSON.stringify(Reflect.get(saver, name), (key, value: unknown) =>
        bytesAsText(key, value instanceof Uint8Array ? [...value] : value),
      ),
    ),
  ]);
};

/** Whether a value is held, and where: named of a value that is left. */
interface Holding {
  readonly holds: (value: string) => boolean;
  readonly places: (value: string) => readonly string[];
}
const holdingInMemory = (app: TestApp): Holding => {
  const held = inMemory(app);
  return { holds: (value) => held.includes(value), places: () => ["in memory"] };
};
const holdingOnFile = (): Holding => ({
  holds: (value) => isInFile(file.path, value),
  places: (value) => placesOf(file.path, value),
});

describe.each([
  ["in memory", testWith(KeptCheckoutApplication), holdingInMemory, 60],
  ["on SQLite", testWith(KeptSqliteCheckoutApplication, { storage: "listed" }), holdingOnFile, 60],
] as const)("#1471: erasures under a random schedule (%s)", (_name, test, heldBy, seeds) => {
  test(
    "no store holds a value of an erased tree after completed; the others' values are kept",
    async ({ app, mockModel }) => {
      mockModel(Clerk).respondWith((request) => {
        const text = JSON.stringify(request);
        const value = /secret~\d+~\d+~/u.exec(text)?.[0] ?? "";
        return text.includes("charge secret") && !text.includes('"tool"')
          ? callTool(Charge, { text: value })
          : replyWith(ReceiptDto, { text: `Done ${value}` });
      });
      await app.ready();
      const search = new ErasureSearch(app);
      const left: string[] = [];
      const threads: string[] = [];
      let kept = 0;
      for (let seed = 1; seed <= (MORE_SEEDS || seeds); seed += 1) {
        const values = await search.trial(seed);
        const { holds, places } = heldBy(app);
        // the place is looked for at once: the next trial writes over it
        for (const value of values.erased.filter(holds))
          left.push(`${value}: ${places(value).join(", ")}`);
        threads.push(...values.threads);
        kept += values.kept.filter(holds).length;
      }

      expect(left).toEqual([]);
      expect(threads).toEqual([]);
      expect(search.unexpected).toEqual([]);
      // it did what it is about
      expect(kept).toBeGreaterThan(0);
      for (const [what, count] of Object.entries(search.counts))
        expect(count, what).toBeGreaterThan(0);
    },
    SEARCH_TIMEOUT,
  );
});
