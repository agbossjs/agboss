/**
 * #1852 (H2): `storeLateWrites` forwards `tenant_id` and `root_execution_id` into `putWrites` so
 * the real tenant's erasure mark refuses the late write and no row is tagged tenant `"default"`,
 * on both built-in stores (SQLite and in-memory).
 */
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, vi } from "vitest";
import {
  Action,
  Application,
  ExecutionContext,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../src/index.js";
import { WorkflowStartTextDto } from "../../src/dto/index.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryCheckpointSaver } from "../../src/infrastructure/in-memory-checkpoint-saver.js";
import { SqliteCheckpointSaver } from "../../src/infrastructure/sqlite/sqlite-checkpoint-saver.js";
import { testWith, TestConcurrency } from "../../src/testing/index.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days, hours, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute, onStart } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";

const file = sqliteFilePerTest();

let stepStarted = false;
let stepSignal: AbortSignal | undefined;
let releaseStep: () => void = () => undefined;
let stepGate: Promise<void> = Promise.resolve();

@Action({
  name: "lwt-undo-action",
  description: "Undoes late booking",
  effect: "idempotent",
  timeout: seconds(30),
  input: { message: WorkflowStartTextDto },
})
class UndoAction {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action({
  name: "lwt-late-book-action",
  description: "Books late",
  effect: "at-least-once",
  reason: "test",
  timeout: hours(2),
  input: { message: WorkflowStartTextDto },
  deps: [ExecutionContext],
  compensateWith: UndoAction,
})
class LateBookAction {
  constructor(private readonly ctx: ExecutionContext) {}
  async execute(): Promise<void> {
    stepSignal = this.ctx.signal;
    stepStarted = true;
    await stepGate;
  }
}

@WorkflowStart({
  name: "lwt-start-workflow-start",
  description: "start",
  input: WorkflowStartTextDto,
})
class Start {}
@WorkflowFinish({
  name: "lwt-finish-workflow-finish",
  description: "finish",
  output: WorkflowStartTextDto,
})
class Finish {}
@Workflow({
  name: "lwt-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(Start).toAction(LateBookAction).toFinish(Finish)] as never,
})
class LwtWorkflow {}

@Application({
  name: "lwt-sqlite-app-application",
  version: "1.0.0",
  modelProvider: TestModelProvider,
  storage: sqliteTestStorage({ pii: { secret: "LWT_PII_SECRET" } }),
  workflows: [LwtWorkflow],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
})
class LwtSqliteAppApplication {}

@Application({
  name: "lwt-memory-app-application",
  version: "1.0.0",
  modelProvider: TestModelProvider,
  workflows: [LwtWorkflow],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
})
class LwtMemoryAppApplication {}

const sqliteTest = testWith(LwtSqliteAppApplication, {
  storage: "listed",
  concurrency: TestConcurrency.Real,
});

const memoryTest = testWith(LwtMemoryAppApplication, {
  concurrency: TestConcurrency.Real,
});

afterEach(() => {
  vi.restoreAllMocks();
  stepStarted = false;
  stepSignal = undefined;
  releaseStep = () => undefined;
  stepGate = Promise.resolve();
});

function writeRows(): { channel: string; tenant_id: string; root_id: string }[] {
  const db = new DatabaseSync(file.path);
  try {
    return db
      .prepare("SELECT channel, tenant_id, root_id FROM checkpoint_writes ORDER BY idx")
      .all() as { channel: string; tenant_id: string; root_id: string }[];
  } finally {
    db.close();
  }
}

function markErasedSqlite(tenantId: string, rootExecutionId: string): void {
  const db = new DatabaseSync(file.path);
  try {
    db.prepare(
      `INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, erased_at)
       VALUES (?, ?, ?)
       ON CONFLICT (tenant_id, root_execution_id) DO UPDATE SET erased_at = excluded.erased_at`,
    ).run(tenantId, rootExecutionId, Date.now());
  } finally {
    db.close();
  }
}

describe("#1852 late write preserves tenant identity and obeys erasure (H2)", () => {
  sqliteTest(
    "SQLite: late write carries tenant_id='acme', is refused after erasure, and writes no 'default' rows",
    async ({ app, clock }) => {
      stepGate = new Promise<void>((resolve) => {
        releaseStep = resolve;
      });

      const origPutWrites = Object.getOwnPropertyDescriptor(
        SqliteCheckpointSaver.prototype,
        "putWrites",
      )?.value as SqliteCheckpointSaver["putWrites"];
      let markedRightBeforeLatePut = false;
      let putError: unknown;
      const seenTenants: (string | undefined)[] = [];
      vi.spyOn(SqliteCheckpointSaver.prototype, "putWrites").mockImplementation(async function (
        this: SqliteCheckpointSaver,
        config,
        writes,
        taskId,
      ) {
        seenTenants.push(config.configurable?.tenant_id as string | undefined);
        const isLate = !markedRightBeforeLatePut && stepSignal?.aborted === true;
        if (isLate) {
          markedRightBeforeLatePut = true;
          markErasedSqlite("acme", "execution-1");
        }
        try {
          await origPutWrites.call(this, config, writes, taskId);
        } catch (err) {
          if (isLate) putError = err;
          throw err;
        }
      });

      const run = execute(
        app,
        Start,
        { text: "secret-tenant-payload" },
        { threadId: "t-lwt-sqlite", tenant: { tenantId: "acme" } },
      );
      run.catch(() => undefined);

      let cancelling: Promise<unknown> = Promise.resolve();
      try {
        await until(() => stepStarted, "late book step to start");
        cancelling = app.cancel("t-lwt-sqlite", { tenantId: "acme" });
        cancelling.catch(() => undefined);
        await until(() => stepSignal?.aborted === true, "step signal to abort");
        for (let i = 0; i < 40; i += 1) await new Promise(setImmediate);
      } finally {
        releaseStep();
      }
      await run.catch(() => undefined);
      await cancelling.catch(() => undefined);
      await clock.advance(seconds(1));

      const defaultRows = writeRows().filter((r) => r.tenant_id === "default");
      expect(seenTenants.every((t) => t === "acme")).toBe(true);
      expect(markedRightBeforeLatePut).toBe(true);
      expect(putError).toMatchObject({ code: "execution.erased" });
      expect(defaultRows).toEqual([]);
    },
  );

  memoryTest(
    "InMemory: late write carries tenant_id='acme' and is refused after real tenant erasure mark",
    async ({ app, clock }) => {
      await app.ready();
      stepGate = new Promise<void>((resolve) => {
        releaseStep = resolve;
      });

      const leases = app.resolve(ExecutionLeaseRepository);
      const origPutWrites = Object.getOwnPropertyDescriptor(
        InMemoryCheckpointSaver.prototype,
        "putWrites",
      )?.value as InMemoryCheckpointSaver["putWrites"];
      let markedRightBeforeLatePut = false;
      let putError: unknown;
      const seenTenants: (string | undefined)[] = [];
      vi.spyOn(InMemoryCheckpointSaver.prototype, "putWrites").mockImplementation(async function (
        this: InMemoryCheckpointSaver,
        config,
        writes,
        taskId,
      ) {
        seenTenants.push(config.configurable?.tenant_id as string | undefined);
        const isLate = !markedRightBeforeLatePut && stepSignal?.aborted === true;
        if (isLate) {
          markedRightBeforeLatePut = true;
          await leases.markErased({ tenantId: "acme", rootExecutionId: "execution-1" });
        }
        try {
          await origPutWrites.call(this, config, writes, taskId);
        } catch (err) {
          if (isLate) putError = err;
          throw err;
        }
      });

      const run = execute(
        app,
        Start,
        { text: "secret-tenant-payload" },
        { threadId: "t-lwt-mem", tenant: { tenantId: "acme" } },
      );
      run.catch(() => undefined);

      let cancelling: Promise<unknown> = Promise.resolve();
      try {
        await until(() => stepStarted, "late book step to start");
        cancelling = app.cancel("t-lwt-mem", { tenantId: "acme" });
        cancelling.catch(() => undefined);
        await until(() => stepSignal?.aborted === true, "step signal to abort");
        for (let i = 0; i < 40; i += 1) await new Promise(setImmediate);
      } finally {
        releaseStep();
      }
      await run.catch(() => undefined);
      await cancelling.catch(() => undefined);
      await clock.advance(seconds(1));

      expect(seenTenants.every((t) => t === "acme")).toBe(true);
      expect(markedRightBeforeLatePut).toBe(true);
      expect(putError).toMatchObject({ code: "execution.erased" });
    },
  );
});
