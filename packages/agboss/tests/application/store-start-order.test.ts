/**
 * #747 — no store is called before the components the container created have started: a store
 * whose own `onInit` readies it (a PostgreSQL schema checked or migrated, a pool opened) is never
 * used before it. `createApp` registers its build (the snapshot and each workflow's config hash, whose drift is
 * the config-drift warning, #1465) only after every `onInit` → `onStart` ran, and the warning is still in
 * `app.warnings` and the start log.
 */
import {
  IN_MEMORY_DATABASE,
  type InMemoryDatabase,
} from "../../src/infrastructure/in-memory-database.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import { beforeEach, describe, expect, it } from "vitest";
import { Application } from "../../src/application/application.js";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import { InMemoryExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { TurnStoreRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import {
  Action,
  Clock,
  IdGenerator,
  Injectable,
  LogLevel,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type OnInit,
  Ttl,
} from "../../src/index.js";
import { logged, resetLogged, RecordingLogger } from "../helpers/log.js";
import { onStart } from "../helpers/flow.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { seconds, days } from "../../src/units/index.js";
import type { BuildStore } from "../../src/turns/index.js";

/** The record store's calls made before its `onInit`, by method name (the test reads it). */
const callsBeforeStart: string[] = [];

/** What `registerBuild` reports: drift, so the start must warn about it. */
const DRIFT = [{ workflow: "note-workflow", version: "1.0.0", configHash: "a".repeat(64) }];

/** The methods of the record store's contract, as `TurnStoreRecordRepository` implements them. */
const methodNamesOf = (prototype: object): string[] =>
  Object.getOwnPropertyNames(prototype).filter(
    (name) =>
      name !== "constructor" &&
      typeof Object.getOwnPropertyDescriptor(prototype, name)?.value === "function",
  );

/**
 * A record store that is ready only once its `onInit` ran — as one on a database whose schema its
 * connection checks at start. Every call before it is noted; the config snapshot reports drift.
 */
@Injectable({ deps: [Clock, IdGenerator, IN_MEMORY_DATABASE] })
class StartedRecordRepository extends InMemoryExecutionRecordRepository implements OnInit {
  #isStarted = false;

  constructor(clock: Clock, idGenerator: IdGenerator, database: InMemoryDatabase) {
    super(clock, idGenerator, database);
    for (const name of methodNamesOf(TurnStoreRecordRepository.prototype)) {
      const method: unknown = Reflect.get(this, name);
      if (typeof method !== "function") continue;
      Reflect.set(this, name, (...args: unknown[]): unknown => {
        if (!this.#isStarted) callsBeforeStart.push(name);
        const result: unknown = Reflect.apply(
          method as (...given: unknown[]) => unknown,
          this,
          args,
        );
        return result;
      });
    }
  }

  onInit(): void {
    this.#isStarted = true;
  }

  /** The build store as the records give it, its registration reporting drift and every call before `onInit` noted. */
  override get builds(): BuildStore {
    const real = super.builds;
    return {
      ...real,
      registerBuild: async (registration) => {
        if (!this.#isStarted) callsBeforeStart.push("builds.registerBuild");
        return { ...(await real.registerBuild(registration)), drift: DRIFT };
      },
    };
  }
}

@WorkflowStart({ name: "note-workflow-start", description: "A note", input: WorkflowStartTextDto })
class NoteWorkflowStart {}

@WorkflowFinish({
  name: "note-workflow-finish",
  description: "Noted",
  output: WorkflowFinishTextDto,
})
class NoteWorkflowFinish {}

@Action({
  timeout: seconds(30),
  name: "note-action",
  description: "Notes the text",
  effect: "read-only",
  input: { text: WorkflowStartTextDto },
  output: WorkflowFinishTextDto,
})
class NoteAction {
  execute(input: { readonly text: WorkflowStartTextDto }): Promise<WorkflowFinishTextDto> {
    return Promise.resolve({ text: input.text.text });
  }
}

@Workflow({
  name: "note-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(NoteWorkflowStart).toAction(NoteAction).toFinish(NoteWorkflowFinish)],
})
class NoteWorkflow {}

@Application({
  name: "started-stores-application",
  version: "1.0.0",
  workflows: [NoteWorkflow],
  budgets: TEST_BUDGETS,
  providers: [StartedRecordRepository, RecordingLogger],
})
class StartedStoresApplication {}

const DRIFT_WARNING =
  /^config "note-workflow" 1\.0\.0 changed without a version bump \(hash [0-9a-f]{8}\)$/;

beforeEach(() => {
  callsBeforeStart.length = 0;
  resetLogged();
});

describe("#747: no store is called before the components started", () => {
  it("AC1: the record store's first call comes after its onInit", async () => {
    const app = await createTestAppWith(StartedStoresApplication, { processEnv: {} });
    await app.close();

    expect(callsBeforeStart).toEqual([]);
  });

  it("AC3: the build's registration still tells the config drift at start: it is a start warning", async () => {
    const app = await createTestAppWith(StartedStoresApplication, { processEnv: {} });
    await app.close();

    expect(app.warnings).toContainEqual(expect.stringMatching(DRIFT_WARNING));
    expect(
      logged.filter((entry) => entry.level === LogLevel.Warn).map((entry) => entry.message),
    ).toContainEqual(expect.stringMatching(DRIFT_WARNING));
  });
});
