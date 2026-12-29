/**
 * #1609: an application that lists a durable record store of its own in `providers` (no `@DatabaseStorage`) is replayed on
 * stores in memory: neither the replay's runs nor the `written` past turns it starts from reach the listed store.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { Application, Injectable, SqliteExecutionRecordRepository } from "../../../src/index.js";
import { ApplicationContext } from "../../../src/flow/context/application-context.js";
import { Clock, IdGenerator } from "../../../src/infrastructure/clock.js";
import { SqliteConnection } from "../../../src/infrastructure/sqlite/sqlite-connection.js";
import { executionHistoryRecordOfJson } from "../../../src/stores/index.js";
import { shadowReplay } from "../../../src/eval/shadow/shadow-replay.js";
import { SpendMeter } from "../../../src/eval/run/spend-meter.js";
import { usd } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { ShadowModelProvider } from "./fixtures/shadow-model.js";
import { ShadowDeskWorkflow, ShadowEmailPiiPolicy } from "./fixtures/shadow.application.js";
import { productionEnv, productionExport } from "./world.js";

const DURABLE = { connection: undefined as SqliteConnection | undefined };
const made: string[] = [];

/** What the listed store's file holds: a store makes its tables when it is constructed. */
const tables = (): unknown[] =>
  DURABLE.connection?.database
    .prepare("SELECT name FROM sqlite_master WHERE name = 'terns'")
    .all() ?? [];

@Injectable({ deps: [Clock, ApplicationContext, IdGenerator] })
class ListedRecords extends SqliteExecutionRecordRepository {
  constructor(clock: Clock, application: ApplicationContext, ids: IdGenerator) {
    if (DURABLE.connection === undefined) throw new Error("no database");
    super(DURABLE.connection, clock, application, ids);
    made.push("records");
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

it("#1609: a replay reads and writes nothing of a record store listed in providers: it is never constructed", async () => {
  const records = readFileSync(world.file, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => executionHistoryRecordOfJson(JSON.parse(line)));
  const { replays } = await shadowReplay({
    application: ListedStoreApplication,
    build: { processEnv: productionEnv(world.dir) },
    records,
    limit: 100,
    sample: 1,
    concurrency: 1,
    meter: new SpendMeter({ maxSpendUsd: usd(10) }),
    saltOverride: undefined,
  });

  expect(replays).toHaveLength(2);
  expect(made).toEqual([]);
  expect(tables()).toEqual([]);
}, 60_000);
