import { beforeEach, describe, expect, it } from "vitest";
import { builtApplicationOf } from "../../src/application/create-app.js";
import { TEST_IDEMPOTENCY_KEYS } from "../../src/application/idempotency-key.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { TEST_PSEUDONYM_KEY } from "../../src/pii/application-key.js";
import { ScriptBook } from "../../src/testing/script-book.js";
import { createScriptedGateway } from "../../src/testing/scripted-gateway.js";
import { execute } from "../helpers/flow.js";
import { resetSharedDatabase } from "../helpers/shared-infrastructure.js";
import { seconds } from "../../src/units/index.js";
import { remoteChildSignals } from "../../src/flow/runtime/remote/remote-child-signals.js";
import { queuedChild } from "../../src/testing/contracts/queued-child.js";
import { buildQueued, queuedLog, type QueuedOptions } from "./queued-builds.js";

/**
 * #1465 part 2 (ADR-0043), the claim of a queued child across a deployment: two builds of one application over one
 * database, each with an instance of its own. An `OtherWorker` child is claimed by an instance other than the one that queued
 * it, so the only question is whether the other build may: one of a lower rank never takes a child a higher one queued, one
 * that cannot continue the child's launch point never takes it, and one that can, does.
 */

const ITEM = { name: "a" };

let database = new InMemoryDatabase();
let pods = 0;

/** One deployment of the build `options`: its app instance over the shared database. */
async function deploy(options: QueuedOptions = {}) {
  const build = buildQueued(options);
  pods += 1;
  const instanceId = `pod-${String(pods)}`;
  const built = await builtApplicationOf(
    build.app,
    { processEnv: {}, gateway: createScriptedGateway(new ScriptBook()) },
    {
      registersBuild: true,
      database,
      quiet: true,
      instanceId,
      idempotencyTestKeys: TEST_IDEMPOTENCY_KEYS,
      piiTestKey: TEST_PSEUDONYM_KEY,
    },
  );
  return { app: built.app, build, instanceId, queue: built.infrastructure.childQueue };
}

/** Waits for the background looks of a just-started instance: store calls only, no timer. */
async function looked(): Promise<void> {
  for (let turn = 0; turn < 200; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

beforeEach(() => {
  database = new InMemoryDatabase();
  resetSharedDatabase();
  queuedLog.ranOn = [];
  pods = 0;
});

describe("a child queued by the build of a higher rank", () => {
  it("is not taken by an instance of the older build, though its snapshot is the same: the parent finds no worker", async () => {
    const old = await deploy({ claimTimeout: seconds(1) });
    const next = await deploy({ version: "1.0.1", claimTimeout: seconds(1) });

    const result = await execute(next.app, next.build.Start, ITEM);

    expect(result).toFinishWith(next.build.Unavailable, ITEM);
    expect(queuedLog.ranOn).toEqual([]);
    // the old instance looked at the row and left it: it was withdrawn by the parent, never run
    await old.app.close();
    await next.app.close();
  });

  it("is taken by an instance of the build of its own rank, and runs there", async () => {
    const first = await deploy({ version: "1.0.1" });
    const second = await deploy({ version: "1.0.1" });

    const result = await execute(first.app, first.build.Start, ITEM);

    expect(result).toFinishWith(first.build.Done, ITEM);
    expect(queuedLog.ranOn).toEqual([second.instanceId]);
    await first.app.close();
    await second.app.close();
  });
});

describe("a child queued by an older build", () => {
  it("is taken by an instance of a newer build that can continue its launch point, and runs there", async () => {
    const old = await deploy();
    const next = await deploy({ version: "1.0.1" });

    const result = await execute(old.app, old.build.Start, ITEM);

    expect(result).toFinishWith(old.build.Done, ITEM);
    expect(queuedLog.ranOn).toEqual([next.instanceId]);
    await old.app.close();
    await next.app.close();
  });

  it("is not taken by an instance of a newer build that has no such child workflow: it stays for a build that has", async () => {
    const old = await deploy({ claimTimeout: seconds(1) });
    const next = await deploy({ renamedChild: true, claimTimeout: seconds(1) });

    const result = await execute(old.app, old.build.Start, ITEM);

    expect(result).toFinishWith(old.build.Unavailable, ITEM);
    expect(queuedLog.ranOn).toEqual([]);
    await old.app.close();
    await next.app.close();
  });
});

describe("the row a build queues", () => {
  it("names the build, its snapshot and rank, and the launch point root:parent:node", async () => {
    const old = await deploy({ claimTimeout: seconds(1) });
    const queue = old.queue;
    const seen: unknown[] = [];
    const save = queue.saveIfAbsent.bind(queue);
    queue.saveIfAbsent = async (child) => {
      seen.push(child);
      return save(child);
    };

    await execute(old.app, old.build.Start, ITEM);
    await old.app.close();

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      status: ExecutionRecordStatus.Queued,
      buildSequence: 1,
      snapshotHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      buildId: expect.any(String),
      entryKey: "queued-root-workflow:queued-root-workflow:queued-item-workflow",
    });
  });

  it("is left queued by the workers of an instance for a snapshot nobody it knows has, and taken by a claim that has no filter", async () => {
    const only = await deploy();
    await only.queue.saveIfAbsent(
      queuedChild("c-1", {
        buildId: "elsewhere",
        snapshotHash: "unknown",
        buildSequence: 1,
        entryKey: "r:p:n",
      }),
    );

    // the instance's own workers keep to what its build may continue: woken, they look at the row and leave it
    remoteChildSignals.queued();
    await looked();
    expect(await only.queue.findByTenantIdAndExecutionId("default", "c-1")).toMatchObject({
      status: ExecutionRecordStatus.Queued,
    });
    expect((await only.queue.claimFirstByStatusQueuedOrderByDepthDesc())?.executionId).toBe("c-1");
    await only.app.close();
  });
});
