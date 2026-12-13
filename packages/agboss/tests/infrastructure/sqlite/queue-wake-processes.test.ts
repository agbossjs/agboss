/**
 * #1555: instances on one SQLite file are woken across processes. Real processes (`tsx`), one file:
 * a child queued — or queued again — by this process is claimed by a waiting process within a
 * fraction of the claimers' 30 s sweep, though that process has no sweep of its own; with the wake-ups
 * dropped the sweep still claims it; two waiting processes never claim one child twice; an idle
 * watch costs next to no CPU.
 */
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startNode, type NodeChild } from "../../helpers/process.js";
import { SWEEP_EVERY } from "../../../src/infrastructure/recovery.js";
import { systemClock } from "../../../src/infrastructure/clock.js";
import { SqliteChildExecutionQueueRepository } from "../../../src/infrastructure/sqlite/sqlite-child-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../../src/infrastructure/execution-record.repository.js";
import { queuedChild } from "../../../src/testing/contracts/queued-child.js";
import { ms } from "../../../src/units/index.js";
import { applicationOn, connectionTo, temporarySqlitePath } from "../contracts/store-kinds.js";

const SCRIPT = fileURLToPath(new URL("./queue-wake-process.ts", import.meta.url));
/** Well under the sweep: a third of it. A wake takes ~100 ms; a loaded machine is given the room. */
const WELL_UNDER_SWEEP = SWEEP_EVERY / 3;

const children: NodeChild[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) {
    child.process.kill("SIGKILL");
    await child.exited;
  }
});

/** A waiting process on `path`, ready when its claimer waits. */
async function waiting(path: string, instance: string, mode: string): Promise<NodeChild> {
  const child = startNode(["--import", "tsx", SCRIPT, path, instance, mode]);
  children.push(child);
  await child.waitFor((message) => message === "ready", 60_000);
  return child;
}

const claimedBy = (child: NodeChild): string[] =>
  child
    .messages()
    .filter((message): message is string => typeof message === "string")
    .filter((message) => message.startsWith("claimed:"))
    .map((message) => message.slice("claimed:".length));

const claimedOf = (id: string) => (message: unknown) => message === `claimed:${id}`;

/** This process as one more instance on the file. */
function here(path: string): SqliteChildExecutionQueueRepository {
  return new SqliteChildExecutionQueueRepository(
    connectionTo(path),
    systemClock,
    applicationOn(path, "instance-here"),
  );
}

describe("#1555: a child queued by another process wakes the waiting one", () => {
  it("is claimed within a fraction of the sweep by a process that has no sweep", async () => {
    const path = temporarySqlitePath();
    const queue = here(path);
    const waiter = await waiting(path, "instance-waiter", "watch");

    await queue.saveIfAbsent(queuedChild("c-1"));
    await waiter.waitFor(claimedOf("c-1"), WELL_UNDER_SWEEP);

    expect(await queue.findByTenantIdAndExecutionId("default", "c-1")).toMatchObject({
      status: ExecutionRecordStatus.Running,
      instanceId: "instance-waiter",
    });
  });

  it("wakes it for a child queued again after it rested at a pause (a release)", async () => {
    const path = temporarySqlitePath();
    const queue = here(path);
    // this process ran the child to a pause before the other one waited
    await queue.saveIfAbsent(queuedChild("c-1"));
    expect(await queue.claimFirstByStatusQueuedOrderByDepthDesc()).toMatchObject({
      executionId: "c-1",
    });
    await queue.completeByTenantIdAndExecutionId("default", "c-1", {
      status: ExecutionRecordStatus.Paused,
    });
    const waiter = await waiting(path, "instance-waiter", "watch");
    expect(claimedBy(waiter)).toEqual([]);

    // the answer comes: the child is queued again
    await queue.saveIfAbsent(queuedChild("c-1", { run: '{"resume":{}}' }));

    await waiter.waitFor(claimedOf("c-1"), WELL_UNDER_SWEEP);
    expect(await queue.findByTenantIdAndExecutionId("default", "c-1")).toMatchObject({
      status: ExecutionRecordStatus.Running,
      instanceId: "instance-waiter",
      run: '{"resume":{}}',
    });
  });
});

describe("#1555: a wake-up lost costs the sweep, never the child", () => {
  it("the sweep claims what no wake-up announced", async () => {
    const path = temporarySqlitePath();
    const queue = here(path);
    const waiter = await waiting(path, "instance-waiter", "lost");

    await queue.saveIfAbsent(queuedChild("c-1"));

    await waiter.waitFor(claimedOf("c-1"), WELL_UNDER_SWEEP);
    expect(claimedBy(waiter)).toEqual(["c-1"]);
  });
});

describe("#1555: two waiting processes, many children", () => {
  it("every child is claimed once, none twice, none left", async () => {
    const path = temporarySqlitePath();
    const queue = here(path);
    const [one, two] = [
      await waiting(path, "instance-one", "watch"),
      await waiting(path, "instance-two", "lost"),
    ];
    const ids = Array.from({ length: 24 }, (_, index) => `c-${String(index)}`);

    for (const id of ids) {
      await queue.saveIfAbsent(queuedChild(id));
      await systemClock.sleep(ms(Math.floor(Math.random() * 40)));
    }
    await vi.waitFor(
      () => {
        expect(claimedBy(one).length + claimedBy(two).length).toBe(ids.length);
      },
      { timeout: WELL_UNDER_SWEEP },
    );

    const claims = [...claimedBy(one), ...claimedBy(two)];
    expect(claims.toSorted()).toEqual(ids.toSorted());
    expect((await queue.countByStatus()).queued).toBe(0);
  });
});

describe("#1555: no busy loop", () => {
  it("an idle watch costs next to no CPU", async () => {
    const path = temporarySqlitePath();
    const waiter = await waiting(path, "instance-waiter", "idle");

    waiter.send("measure");
    const reported = (await waiter.waitFor(
      (message) => typeof message === "string" && message.startsWith("cpu:"),
      30_000,
    )) as string;

    const microseconds = Number(reported.slice("cpu:".length));
    // a spinning loop uses the whole 2 s window; one read every 100 ms uses a few milliseconds
    expect(microseconds).toBeLessThan(500_000);
  });
});
