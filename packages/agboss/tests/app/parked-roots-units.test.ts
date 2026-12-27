import { storeClockOf } from "../helpers/store-clock.js";
import { describe, expect, it } from "vitest";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { claimParked, knownRootBar, parkedAsMarked } from "../../src/app/parked-roots.js";
import { unparkedLeftRoots } from "../../src/app/remote/root-parked.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import type { TreeMarks } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryRootExecutionQueueRepository } from "../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { queuedRoot } from "../../src/testing/contracts/queued-root.js";
import { VirtualClock } from "../../src/testing/index.js";

/** #1890: the row of a root that did not begin follows its tree's marks, whatever lands between two reads of them. */

const NONE: TreeMarks = { isCancelRequested: false };
const PAUSED: TreeMarks = { isCancelRequested: false, pause: { mode: InterruptMode.AfterStep } };
const CANCELLED: TreeMarks = { isCancelRequested: true, pause: { mode: InterruptMode.AfterStep } };
const { Paused, Queued, Running } = ExecutionRecordStatus;

/** A queue with one root, and marks that read as `script` says, the last of it for ever. */
async function rig(...script: readonly (TreeMarks | Error)[]) {
  const clock = new VirtualClock();
  const queue = new InMemoryRootExecutionQueueRepository(
    storeClockOf(clock),
    applicationContextOf({
      name: "parked-roots",
      version: "1.0.0",
      instanceId: "instance-1",
      startedAt: clock.now(),
    }),
    new InMemoryDatabase(),
  );
  await queue.enqueue(queuedRoot("r-1"));
  let read = 0;
  const leases = {
    markedOf: (): Promise<TreeMarks> => {
      const marks = script[Math.min(read, script.length - 1)] ?? NONE;
      read += 1;
      return marks instanceof Error ? Promise.reject(marks) : Promise.resolve(marks);
    },
  };
  const warnings: { code: string; text: string }[] = [];
  const log = {
    info: () => undefined,
    warn: (code: string, text: string) => void warnings.push({ code, text }),
    error: () => undefined,
  };
  const status = async () => (await queue.findByTenantIdAndExecutionId("default", "r-1"))?.status;
  return { queue, leases, log, warnings, status, parts: { leases, rootQueue: queue } };
}

const ROOT = { tenantId: "default", executionId: "r-1" };

describe("a root's row follows its tree's marks (#1890)", () => {
  it("is parked while the tree is paused, and queued while it is not", async () => {
    const paused = await rig(PAUSED);
    expect(await parkedAsMarked(paused.parts, ROOT)).toBe(true);
    expect(await paused.status()).toBe(Paused);

    const lifted = await rig(NONE);
    await lifted.queue.parkByTenantIdAndExecutionId("default", "r-1");
    expect(await parkedAsMarked(lifted.parts, ROOT)).toBe(false);
    expect(await lifted.status()).toBe(Queued);
  });

  it("goes back to the queue when the pause is lifted, or a cancel lands, as it is parked", async () => {
    for (const late of [NONE, CANCELLED]) {
      const at = await rig(PAUSED, late);
      expect(await parkedAsMarked(at.parts, ROOT)).toBe(false);
      expect(await at.status()).toBe(Queued);
    }
  });

  it("is parked again when a new pause lands as it is queued", async () => {
    const at = await rig(NONE, PAUSED);
    await at.queue.parkByTenantIdAndExecutionId("default", "r-1");
    expect(await parkedAsMarked(at.parts, ROOT)).toBe(true);
    expect(await at.status()).toBe(Paused);
  });

  it("a stop is no pause, and marks that cannot be read are unknown, never none", async () => {
    const stopped = await rig({
      ...PAUSED,
      stop: { mode: InterruptMode.AfterStep },
    });
    expect(await knownRootBar(stopped.leases, ROOT)).toBe("ending");
    const unread = await rig(new Error("down"));
    expect(await knownRootBar(unread.leases, ROOT)).toBeUndefined();
  });
});

describe("a claimed root whose tree is paused (#1890)", () => {
  it("is given up parked; lifted meanwhile, it is queued again; with no answer of the store it stays claimed", async () => {
    const parked = await rig(PAUSED);
    const claimed = await parked.queue.claimNextQueued();
    expect(claimed && (await claimParked(parked.parts, claimed))).toBe(true);
    expect(await parked.status()).toBe(Paused);

    const lifted = await rig(NONE);
    const free = await lifted.queue.claimNextQueued();
    expect(free && (await claimParked(lifted.parts, free))).toBe(true);
    expect(await lifted.status()).toBe(Queued);

    const down = await rig(new Error("down"));
    const kept = await down.queue.claimNextQueued();
    expect(kept && (await claimParked(down.parts, kept))).toBe(false);
    expect(await down.status()).toBe(Running);
  });
});

describe("the sweep's look at the parked roots (#1890)", () => {
  it("queues one whose tree is not paused, and leaves a paused one alone", async () => {
    const left = await rig(NONE);
    await left.queue.parkByTenantIdAndExecutionId("default", "r-1");
    await unparkedLeftRoots(left);
    expect(await left.status()).toBe(Queued);

    const paused = await rig(PAUSED);
    await paused.queue.parkByTenantIdAndExecutionId("default", "r-1");
    await unparkedLeftRoots(paused);
    expect(await paused.status()).toBe(Paused);
  });

  it("reads every page", async () => {
    const at = await rig(NONE);
    for (let turn = 2; turn <= 102; turn += 1)
      await at.queue.enqueue(queuedRoot(`r-${String(turn)}`));
    for (let turn = 1; turn <= 102; turn += 1)
      await at.queue.parkByTenantIdAndExecutionId("default", `r-${String(turn)}`);
    await unparkedLeftRoots(at);
    expect(await at.queue.countByStatus()).toMatchObject({ queued: 102, parked: 0 });
  });

  it("tells of a store that fails, and leaves the row", async () => {
    const at = await rig(new Error("down"));
    await at.queue.parkByTenantIdAndExecutionId("default", "r-1");
    await unparkedLeftRoots(at);
    expect(at.warnings).toStrictEqual([
      { code: "root-queue.failed", text: "the paused roots could not be looked at: Error: down" },
    ]);
    expect(await at.status()).toBe(Paused);
  });
});
