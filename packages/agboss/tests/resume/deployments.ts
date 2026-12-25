import type { MeterProvider } from "@opentelemetry/api";
import { vi } from "vitest";
import { builtApplicationOf } from "../../src/application/create-app.js";
import { TEST_IDEMPOTENCY_KEYS } from "../../src/application/idempotency-key.js";
import type { Class } from "../../src/components/injection.js";
import type { ExecutionRole } from "../../src/index.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { TEST_PSEUDONYM_KEY } from "../../src/pii/application-key.js";
import type { QueuedChildExecution } from "../../src/infrastructure/child-execution-queue.repository.js";
import type { PauseRecord } from "../../src/infrastructure/pause-record.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { ScriptBook } from "../../src/testing/script-book.js";
import { createScriptedGateway } from "../../src/testing/scripted-gateway.js";
import { resetSharedDatabase } from "../helpers/shared-infrastructure.js";

/** Lets the work the instances have started come to rest; no time passes on their clock. */
export const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 200; turn += 1) await new Promise((next) => setImmediate(next));
};

/** One pod of a build, and what the store says of an execution as that pod reads it. */
export interface Pod {
  readonly app: Awaited<ReturnType<typeof builtApplicationOf>>["app"];
  readonly instanceId: string;
  /** How often this instance tried to take an execution's lease, a child's with its own id. */
  readonly tries: (id: string) => number;
  /** The pauses of an execution's tree, a child's under its own id. */
  readonly pauses: (id: string) => Promise<readonly PauseRecord[]>;
  /** The queue's row of a child. */
  readonly child: (id: string) => Promise<QueuedChildExecution | undefined>;
  /** The rank of the build that took the execution last. */
  readonly latest: (id: string) => Promise<number | undefined>;
  readonly status: (id: string) => Promise<string | undefined>;
}

/** The pods of a rolling deployment (#1614): whole applications of several builds, on one store and one clock. */
export class Deployments {
  clock = new VirtualClock();
  #database = new InMemoryDatabase();
  #pods = 0;
  readonly #apps = new Set<{ close(): Promise<void> }>();

  /** An empty store and a new clock, before each test. */
  reset(): void {
    this.clock = new VirtualClock();
    this.#database = new InMemoryDatabase();
    resetSharedDatabase();
  }

  async start(
    app: Class,
    {
      role,
      book = new ScriptBook(),
      meterProvider,
      processEnv = {},
    }: {
      role?: ExecutionRole | undefined;
      book?: ScriptBook;
      meterProvider?: MeterProvider;
      processEnv?: Readonly<Record<string, string | undefined>>;
    } = {},
  ): Promise<Pod> {
    this.#pods += 1;
    const instanceId = `pod-${String(this.#pods)}`;
    const built = await builtApplicationOf(
      app,
      {
        processEnv,
        gateway: createScriptedGateway(book),
        ...(role === undefined ? {} : { role }),
        ...(meterProvider === undefined ? {} : { meterProvider }),
      },
      {
        registersBuild: true,
        database: this.#database,
        quiet: true,
        clock: this.clock,
        instanceId,
        idempotencyTestKeys: TEST_IDEMPOTENCY_KEYS,
        piiTestKey: TEST_PSEUDONYM_KEY,
      },
    );
    this.#apps.add(built.app);
    const { records, childQueue, executionLeases, pausedExecutions } = built.infrastructure;
    const taking = vi.spyOn(executionLeases, "acquire");
    return {
      app: built.app,
      instanceId,
      tries: (id: string) => taking.mock.calls.filter(([, tree]) => tree === id).length,
      pauses: (id: string) => pausedExecutions.findAllByTenantIdAndRootExecutionId("default", id),
      child: (id: string) => childQueue.findByTenantIdAndExecutionId("default", id),
      latest: async (id: string) =>
        (await records.builds.executionBuild("default", id))?.latest.buildSequence,
      status: async (id: string) => (await records.findByTenantIdAndRunId("default", id))?.status,
    };
  }

  async close(): Promise<void> {
    await Promise.all([...this.#apps].map((app) => app.close()));
    this.#apps.clear();
  }
}
