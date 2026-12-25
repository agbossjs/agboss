/**
 * #1926: the hold policy in a real application, on a thread that has an owner: its timed cancel ends the held execution with its
 * undo, once, and its automatic lift reaches it as well.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { ExecutionLeaseRepository } from "../../src/index.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { testWith } from "../../src/testing/index.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { logged, resetLogged } from "../helpers/log.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  HELD_CHILD_KEY,
  HELD_TTL,
  HeldChildApplication,
  HeldParentStart,
  reserved,
} from "./held-child.fixture.js";

sqliteFilePerTest();
const test = testWith(HeldChildApplication, { storage: "listed" });
const THREAD = { threadId: "held-thread", ownerId: "owner-1" };

beforeEach(() => {
  vi.stubEnv(HELD_CHILD_KEY, "key-one");
  resetLogged();
  Object.assign(reserved, { done: 0, undone: 0 });
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("#1926: the hold policy acts on a real thread, whoever owns it", () => {
  test("an execution held longer than its ttl is cancelled, whoever's thread it is, and the history names the policy", async ({
    app,
    clock,
  }) => {
    const { executionId } = await execute(app, HeldParentStart, { text: "an order" }, THREAD);
    const tree = { tenantId: "default", rootExecutionId: executionId };
    await app
      .resolve(ExecutionLeaseRepository)
      .raiseFrameworkHold(tree, { reason: HoldReason.RestoredValueInvalid });

    await clock.advance(HELD_TTL);
    await vi.waitFor(async () => {
      await clock.advance(seconds(5));
      const record = await app
        .resolve(ExecutionRecordRepository)
        .findByTenantIdAndRunId("default", executionId);
      expect(record?.status).toBe("cancelled");
    });

    expect(logged.map((line) => line.code)).not.toContain("hold.ttl-failed");
    await clock.advance(HELD_TTL);
    expect(reserved).toEqual({ done: 1, undone: 1 });
    expect((await app.listHeld()).items).toEqual([]);
    const history = await app.getStatusHistory(THREAD.threadId);
    expect(history).toContainEqual(
      expect.objectContaining({ toStatus: "cancelling", actor: "system:hold-policy" }),
    );
  });

  test("its automatic lift reaches an owned thread too: held by another build, lifted onto this one", async ({
    app,
    clock,
  }) => {
    const { executionId } = await execute(app, HeldParentStart, { text: "an order" }, THREAD);
    const tree = { tenantId: "default", rootExecutionId: executionId };
    const leases = app.resolve(ExecutionLeaseRepository);
    await leases.raiseFrameworkHold(tree, {
      reason: HoldReason.NoCompatibleBuild,
      heldByBuildId: "another-build",
    });

    await vi.waitFor(async () => {
      await clock.advance(seconds(5));
      expect((await app.listHeld()).items).toEqual([]);
    });

    expect(logged).toContainEqual(
      expect.objectContaining({ code: "hold.auto-lifted", executionId }),
    );
  });
});
