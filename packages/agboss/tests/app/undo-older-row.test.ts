/**
 * #1860: an undo that an older build began and this one repeats. The older build kept the refund's row under the child's id, as if the
 * child were a root, and the child's identity without the step that launched it. The refund is found by its step, so it is sent once.
 */
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import type * as ChildThread from "../../src/flow/runtime/child-thread.js";
import type { ChildIdentityRecord } from "../../src/flow/runtime/child-records.js";
import { SealingOutboundCallsRepository } from "../../src/app/sealed-outbound-calls.js";
import { ChildExecutionQueueRepository } from "../../src/infrastructure/child-execution-queue.repository.js";
import { ExecutionHistoryRepository } from "../../src/index.js";
import { testWith, type TestApp } from "../../src/testing/index.js";
import { seconds, type Milliseconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  outbound,
  PAYER,
  resetOutbound,
  undoApplicationOf,
} from "./fixtures/undo-outbound.fixture.js";
import { erasedOn } from "../helpers/erased.js";

const identities = vi.hoisted(() => ({ isOlder: false, written: 0 }));

// an older build's identity: no launching step in the child's marker
vi.mock("../../src/flow/runtime/child-thread.js", async (importOriginal) => {
  const original = await importOriginal<typeof ChildThread>();
  const saveChildMarker: typeof original.saveChildMarker = (checkpointer, at, marker) => {
    if (!identities.isOlder) return original.saveChildMarker(checkpointer, at, marker);
    identities.written += 1;
    const { launchedBy: _launchedBy, ...child }: ChildIdentityRecord = marker.child;
    return original.saveChildMarker(checkpointer, at, { ...marker, child });
  };
  return { ...original, saveChildMarker };
});

const file = sqliteFilePerTest();
beforeEach(() => {
  resetOutbound();
  Object.assign(identities, { isOlder: false, written: 0 });
});

afterEach(() => {
  vi.restoreAllMocks();
});

const THREAD = "t-undo";
const { application, starts } = undoApplicationOf("older", "none", true);
const pair = testWith(application, { storage: "listed", instances: 2 });
const single = testWith(application, { storage: "listed" });

const queryOf = <T>(run: (database: DatabaseSync) => T): T => {
  const database = new DatabaseSync(file.path);
  try {
    return run(database);
  } finally {
    database.close();
  }
};
/** The refund's rows: the root each is kept under. */
const refundRoots = (): unknown[] =>
  queryOf((database) =>
    database
      .prepare("SELECT root_execution_id AS root FROM outbound_calls WHERE name = 'refund'")
      .all()
      .map(({ root }) => root),
  );
/** The refund's row as the older build wrote it: kept, and sealed, under the child as its own root. */
const keepsUnderTheChild = (): void => {
  const { prototype } = SealingOutboundCallsRepository;
  const save: unknown = Reflect.get(prototype, "saveIfAbsent");
  if (typeof save !== "function") throw new Error("the sealed calls record an intent");
  vi.spyOn(prototype, "saveIfAbsent").mockImplementation(function (
    this: SealingOutboundCallsRepository,
    key,
    intent,
  ) {
    const root = key.name === "refund" ? { rootExecutionId: "execution-2" } : {};
    return Reflect.apply(save, this, [key, { ...intent, ...root }]) as Promise<boolean>;
  });
};
const statusOf = async (app: TestApp): Promise<unknown> => {
  const [root] = await app.resolve(ExecutionHistoryRepository).findAllByExecutionId("execution-1");
  return root?.status;
};

describe("an undo begun by an older build", () => {
  for (const hangs of ["sent", "answered"] as const)
    pair(`a refund ${hangs} there is not sent again`, async ({ apps, clock }) => {
      const [first, second] = apps;
      if (first === undefined || second === undefined) throw new Error("two instances run");
      await first.ready();
      await second.ready();
      // the first instance runs the child itself, and its undo
      vi.spyOn(
        second.resolve(ChildExecutionQueueRepository),
        "claimFirstByStatusQueuedOrderByDepthDesc",
      ).mockResolvedValue(undefined);
      identities.isOlder = true;
      keepsUnderTheChild();
      outbound.hangsOnce = hangs;
      outbound.afterCharge = () => first.cancel(THREAD);
      const run = execute(first, starts.far, { text: "pay" }, { threadId: THREAD });
      run.catch(() => undefined);
      await until(async () => {
        await clock.advance(seconds(1));
        return outbound.sent.includes("refund") && outbound.hangsOnce === undefined;
      }, "the refund to be sent");
      // from here on only the second instance runs it: its sweep may take the tree over while the first one closes
      outbound.refundRan = undefined;
      // shorter than the call's own timeout, which would end the undo as failed
      const closed = first.close({ timeout: seconds(2) });
      await clock.advance(seconds(2));
      await closed;
      await run.catch(() => undefined);
      expect(refundRoots()).toEqual(["execution-2"]);

      await until(async () => {
        await clock.advance(seconds(10));
        return (await statusOf(second)) === "cancelled";
      }, "the second instance to end the tree");

      expect(identities.written).toBeGreaterThan(0);
      // the undo ran again, in its tree now
      expect(outbound.refundRan).toMatchObject({ parent: "execution-1", root: "execution-1" });
      expect(outbound.sent).toEqual(["charge", "refund"]);
      expect(refundRoots()).toEqual(["execution-2"]);
    });

  for (const part of ["far", "farther", "child"] as const)
    single(`${part}: a child whose identity keeps no launching step is undone`, async ({ app }) => {
      identities.isOlder = true;
      outbound.afterCharge = () => app.cancel(THREAD);

      const ended = await execute(app, starts[part], { text: "pay" }, { threadId: THREAD });

      expect(ended.status).toBe("cancelled");
      expect(identities.written).toBeGreaterThan(0);
      expect(outbound.sent).toEqual(["charge", "refund"]);
      expect(outbound.refundRan).toMatchObject({ root: "execution-1" });
      expect(refundRoots()).toEqual(["execution-1"]);
    });
});

/** Every row of every table that holds `text`, by its table. */
const tablesWith = (text: string): readonly string[] =>
  queryOf((database) =>
    database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map(({ name }) => String(name))
      .filter((name) =>
        database
          .prepare(`SELECT * FROM "${name}"`)
          .all()
          .some((row) =>
            Object.values(row).some((value) =>
              (value instanceof Uint8Array
                ? Buffer.from(value).toString("latin1")
                : String(value)
              ).includes(text),
            ),
          ),
      ),
  );

describe("a result kept inside an undo (runOnce)", () => {
  for (const part of ["root", "child", "far", "farther"] as const)
    single(`${part}: gone when the tree is erased while the undo runs`, async ({ app }) => {
      outbound.isNoted = true;
      outbound.afterCharge = () => app.cancel(THREAD);
      const before: string[] = [];
      outbound.beforeRefund = () => {
        before.push(...tablesWith(PAYER));
        return erasedOn(
          app,
          { threadId: THREAD },
          { abandonUndo: true, undoDrainTimeout: 0 as Milliseconds },
        );
      };

      await execute(app, starts[part], { text: "pay" }, { threadId: THREAD }).catch(
        () => undefined,
      );

      expect(before).toContain("fenced_effect_business_results");
      expect(tablesWith(PAYER)).toEqual([]);
    });
});
