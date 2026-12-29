/**
 * #1609: an application that lists a durable record store of its own in `providers` (no `@DatabaseStorage`) has the `written`
 * past turns of a shadow replay in it, each with the run it is of. The idle sweep still takes their thread after its ttl.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { Application, Injectable, SqliteExecutionRecordRepository } from "../../../src/index.js";
import { ApplicationContext } from "../../../src/flow/context/application-context.js";
import { Clock, IdGenerator } from "../../../src/infrastructure/clock.js";
import { idleThreadsExpiry } from "../../../src/infrastructure/retention-idle-threads.js";
import type { RetentionSources } from "../../../src/infrastructure/retention-sweep.js";
import { SqliteConnection } from "../../../src/infrastructure/sqlite/sqlite-connection.js";
import { executionHistoryRecordOfJson } from "../../../src/stores/index.js";
import { shadowReplay } from "../../../src/eval/shadow/shadow-replay.js";
import { SpendMeter } from "../../../src/eval/run/spend-meter.js";
import { days, hours, usd } from "../../../src/units/index.js";
import { asFixture } from "../../helpers/as-fixture.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { ShadowModelProvider } from "./fixtures/shadow-model.js";
import { ShadowDeskWorkflow, ShadowEmailPiiPolicy } from "./fixtures/shadow.application.js";
import { productionEnv, productionExport } from "./world.js";

const DURABLE = { connection: undefined as SqliteConnection | undefined };
const made: ListedRecords[] = [];

const statuses = (): unknown[] =>
  DURABLE.connection?.database
    .prepare("SELECT status FROM terns ORDER BY rowid")
    .all()
    .map(({ status }) => status) ?? [];

@Injectable({ deps: [Clock, ApplicationContext, IdGenerator] })
class ListedRecords extends SqliteExecutionRecordRepository {
  constructor(clock: Clock, application: ApplicationContext, ids: IdGenerator) {
    if (DURABLE.connection === undefined) throw new Error("no database");
    super(DURABLE.connection, clock, application, ids);
    made.push(this);
  }
}

@Application({
  name: "shadow-replay-application",
  modelProvider: ShadowModelProvider,
  providers: [ShadowModelProvider, ListedRecords],
  version: "1.0.0",
  workflows: [ShadowDeskWorkflow],
  piiPolicies: [ShadowEmailPiiPolicy],
  budgets: TEST_BUDGETS,
})
class ListedStoreApplication {}

let world: { readonly dir: string; readonly file: string };
beforeAll(async () => {
  world = await productionExport([
    { threadId: "t-thread-0", turns: ["case:first order 9", "case:followup"] },
  ]);
  DURABLE.connection = new SqliteConnection({ kind: "sqlite", path: join(world.dir, "listed.db") });
}, 60_000);
afterAll(() => DURABLE.connection?.onDestroy());

it("#1609: the idle sweep removes a thread that holds a past turn a replay wrote, never run", async () => {
  const records = readFileSync(world.file, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => executionHistoryRecordOfJson(JSON.parse(line)));
  await shadowReplay({
    application: ListedStoreApplication,
    build: { processEnv: productionEnv(world.dir) },
    records,
    limit: 100,
    sample: 1,
    concurrency: 1,
    meter: new SpendMeter({ maxSpendUsd: usd(10) }),
    saltOverride: undefined,
  });
  const [threadRecords] = made;
  expect(statuses()).toEqual(["answered", "written", "answered"]);

  const threadTtls = new Map([["shadow-desk-workflow", hours(1)]]);
  const sources = asFixture<RetentionSources>({ threadRecords, threadTtls });
  const removed = await idleThreadsExpiry(sources).remove?.(new Date(Date.now() + days(3650)));

  expect(removed).toBe(1);
  expect(statuses()).toEqual([]);
}, 60_000);
