/**
 * #1621 — a fork of a running execution, corner cases:
 * 1. Parent erasure vs fork's 30s lease wait (in-memory & SQLite).
 * 2. Fork undo with runOnce (FencedEffectRepository) and sendOnce on SQLite.
 * 3. Third execution trying to replay an effect whose undo was refused (reliedBy).
 * 4. Cross-tenant / cross-owner fork claim and resting-source oracle checks.
 */
import { afterEach, describe, expect, it } from "vitest";
import { eraseDataIn } from "../../../src/app/erase-data.js";
import { erasureStatusIn } from "../../../src/app/erase-jobs.js";
import type { EraseSurface } from "../../../src/app/erase-surface.js";
import { EraseStatus } from "../../../src/app/erase-types.js";
import {
  DurableExecutionStatus,
  ExecutionCancelOutcome,
  type DurableExecutionState,
  type ExecutionCancelRequest,
  type ExecutionControl,
  type ExecutionTreeOfThread,
} from "../../../src/app/execution-control.js";
import {
  Action,
  Application,
  Channel,
  ExternalTask,
  Idempotency,
  OutboundRecovery,
  Reconciliation,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../../src/index.js";
import type { ChannelAsk } from "../../../src/channels/channel-handler.js";
import { ChannelOutcome } from "../../../src/channels/channel-outcome.js";
import { ForkError } from "../../../src/core/error-families/fork-errors.js";
import { ForkSourceGoneError } from "../../../src/core/erasure-errors.js";
import { Bool, Text } from "../../../src/dto/index.js";
import {
  ErasureKind,
  ErasureStatus,
  type ErasureTarget,
  type StoreErasure,
} from "../../../src/infrastructure/execution-erasure.js";
import { PauseRespondent } from "../../../src/pause/respondent.js";
import { createAppWith } from "../../../src/application/create-app.js";
import { hours, minutes, seconds, days, type Milliseconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { execute, onStart } from "../../helpers/flow.js";
import { sqliteTestStorage } from "../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { sqliteFilePerTest } from "../../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { BACKENDS, swept, type ActorBackend } from "../erase-actor.fixture.js";

const TENANT = "default";
const NO_WAIT = { undoDrainTimeout: 0 as Milliseconds };
const nothing: StoreErasure = { erased: {}, tombstoned: {}, cleared: {}, notSelected: [] };

class RecordingStore {
  readonly asked: string[] = [];
  eraseData({ scope }: ErasureTarget): Promise<StoreErasure> {
    this.asked.push(
      scope.kind === ErasureKind.Thread
        ? scope.threadId
        : scope.kind === ErasureKind.Owner
          ? scope.ownerId
          : scope.tenantId,
    );
    return Promise.resolve(nothing);
  }
}

class ToggleControl implements ExecutionControl {
  readonly running = new Set<string>();
  cancelExecution(_request: ExecutionCancelRequest) {
    return Promise.resolve(ExecutionCancelOutcome.Requested);
  }
  executionStateOf({ rootExecutionId }: ExecutionTreeOfThread): Promise<DurableExecutionState> {
    return Promise.resolve(
      this.running.has(rootExecutionId)
        ? { status: DurableExecutionStatus.Running }
        : { status: DurableExecutionStatus.Cancelled },
    );
  }
  claimExecutionId() {
    return Promise.resolve(true);
  }
}

const worldOf = (make: () => ActorBackend) => {
  const backend = make();
  const store = new RecordingStore();
  const control = new ToggleControl();
  const surface: EraseSurface = backend.surface({ control, stores: { store } });
  return { backend, store, control, surface };
};

describe.each(BACKENDS.map((make) => [make().name, make] as const))(
  "live-fork review: erasure lease wait (%s)",
  (_name, make) => {
    it("parent erasure does not complete before a fork's own 30s lease wait has elapsed", async () => {
      const { backend, control, surface } = worldOf(make);
      await backend.leases.claimExecutionId({
        executionId: "a",
        tenantId: TENANT,
        ownerId: "o-a",
        threadId: "t-a",
      });
      await backend.leases.claimExecutionId({
        executionId: "b",
        tenantId: TENANT,
        ownerId: "o-b",
        threadId: "t-b",
        forkedFrom: { rootExecutionId: "a" },
      });
      control.running.add("b");

      // t = 0: parent marks "a" and waits for fork "b" (still running)
      const first = await eraseDataIn(surface, { threadId: "t-a" }, NO_WAIT);
      expect(first.status).toBe(EraseStatus.WaitingForForks);

      // t = 65s: parent's own lease wait (60s) is long over; now "b" stops running and marks "b"
      await backend.clock.advance(seconds(65));
      control.running.clear();
      const [fork] = first.forks;
      // sweep look marks "b" (sets isOwnErased = true) and leaves "b" in Running (needs 60s wait)
      await swept(surface, { onFailure: () => undefined });
      const forkStatus = await erasureStatusIn(surface, fork?.jobId ?? "");
      expect(forkStatus?.status).toBe(EraseStatus.Running);

      // t = 66s: only 1s after "b" was marked — parent MUST NOT report Completed yet!
      await backend.clock.advance(seconds(1));
      const parentAgain = await erasureStatusIn(surface, first.jobId);
      expect(parentAgain?.status).not.toBe(EraseStatus.Completed);

      // sweep look on parent at t = 66s: MUST NOT finish parent while fork "b" is still in its lease wait
      await swept(surface, { onFailure: () => undefined });
      const afterSweep = await erasureStatusIn(surface, first.jobId);
      expect(afterSweep?.status).not.toBe(EraseStatus.Completed);

      // once 60s pass since "b" was marked, both complete
      await backend.clock.advance(seconds(60));
      await swept(surface, { onFailure: () => undefined });
      expect((await erasureStatusIn(surface, first.jobId))?.status).toBe(EraseStatus.Completed);
      expect((await erasureStatusIn(surface, fork?.jobId ?? ""))?.status).toBe(
        EraseStatus.Completed,
      );
    });

    it("direct eraseDataIn call on parent waits for a fork's own recent mark and completes after it", async () => {
      const { backend, control, surface } = worldOf(make);
      await backend.leases.claimExecutionId({
        executionId: "a",
        tenantId: TENANT,
        ownerId: "o-a",
        threadId: "t-a",
      });
      await backend.leases.claimExecutionId({
        executionId: "b",
        tenantId: TENANT,
        ownerId: "o-b",
        threadId: "t-b",
        forkedFrom: { rootExecutionId: "a" },
      });
      control.running.add("b");
      const first = await eraseDataIn(surface, { threadId: "t-a" }, NO_WAIT);
      expect(first.status).toBe(EraseStatus.WaitingForForks);

      // 65s later, fork "b" marks its tree; only 1s after "b"'s mark, caller calls eraseDataIn again on "t-a"
      await backend.clock.advance(seconds(65));
      control.running.clear();
      await swept(surface, { onFailure: () => undefined });
      await backend.clock.advance(seconds(1));
      const before = backend.clock.now().getTime();

      const completed = await eraseDataIn(surface, { threadId: "t-a" }, NO_WAIT);
      expect(completed.status).toBe(EraseStatus.Completed);
      // must wait at least the remaining lease time from "b"'s mark (29s+ on monotonic, 59s on wall clock)
      expect(backend.clock.now().getTime() - before).toBeGreaterThanOrEqual(seconds(29));
    });

    it("a cycle of forks (a <-> b) completes without deadlock and respects the later mark", async () => {
      const { backend, control, surface } = worldOf(make);
      await backend.leases.claimExecutionId({
        executionId: "a",
        tenantId: TENANT,
        ownerId: "o-a",
        threadId: "t-a",
      });
      await backend.leases.claimExecutionId({
        executionId: "b",
        tenantId: TENANT,
        ownerId: "o-b",
        threadId: "t-b",
        forkedFrom: { rootExecutionId: "a" },
      });
      await backend.leases.claimExecutionId({
        executionId: "a-2",
        tenantId: TENANT,
        ownerId: "o-a",
        threadId: "t-a",
        forkedFrom: { rootExecutionId: "b" },
      });
      control.running.add("b");
      const first = await eraseDataIn(surface, { threadId: "t-a" }, NO_WAIT);
      expect(first.status).toBe(EraseStatus.WaitingForForks);

      await backend.clock.advance(seconds(65));
      control.running.clear();
      await swept(surface, { onFailure: () => undefined });
      await backend.clock.advance(seconds(1));
      await swept(surface, { onFailure: () => undefined });
      expect((await erasureStatusIn(surface, first.jobId))?.status).not.toBe(EraseStatus.Completed);

      await backend.clock.advance(seconds(60));
      await swept(surface, { onFailure: () => undefined });
      const [fork] = first.forks;
      expect((await erasureStatusIn(surface, first.jobId))?.status).toBe(EraseStatus.Completed);
      expect((await erasureStatusIn(surface, fork?.jobId ?? ""))?.status).toBe(
        EraseStatus.Completed,
      );
    });

    it("cross-tenant claimExecutionId with forkedFrom another tenant's root is refused", async () => {
      const { backend } = worldOf(make);
      await backend.leases.claimExecutionId({
        executionId: "tenant-a-root",
        tenantId: "tenant-a",
        ownerId: "alice",
        threadId: "t-a",
      });
      await expect(
        backend.leases.claimExecutionId({
          executionId: "tenant-b-fork",
          tenantId: "tenant-b",
          ownerId: "mallory",
          threadId: "t-b",
          forkedFrom: { rootExecutionId: "tenant-a-root" },
        }),
      ).rejects.toBeInstanceOf(ForkSourceGoneError);
    });

    it("parent waits from the latest of own and fork marks, handles keyless parent with erasing fork, and preserves earlier fork mark", async () => {
      const { backend, control, surface } = worldOf(make);
      await backend.leases.claimExecutionId({
        executionId: "a",
        tenantId: TENANT,
        ownerId: "o-a",
        threadId: "t-a",
      });
      await backend.leases.claimExecutionId({
        executionId: "b",
        tenantId: TENANT,
        ownerId: "o-b",
        threadId: "t-b",
        forkedFrom: { rootExecutionId: "a" },
      });
      // fork marked at t=0; parent marked at t=65s; at t=66s parent must still wait
      const origMark = backend.leases.markErased.bind(backend.leases);
      surface.leases.markErased = async (tree) => {
        if (tree.rootExecutionId === "b") await backend.clock.advance(seconds(10));
        return origMark(tree);
      };
      const before = backend.clock.now().getTime();
      const done = await eraseDataIn(surface, { threadId: "t-a" }, NO_WAIT);
      expect(done.status).toBe(EraseStatus.Completed);
      expect(backend.clock.now().getTime() - before).toBeGreaterThanOrEqual(seconds(40));

      // parent with 0 own trees waiting for an erasing fork completes once fork's lease wait ends
      const emptyWorld = worldOf(make);
      await emptyWorld.backend.leases.claimExecutionId({
        executionId: "b2",
        tenantId: TENANT,
        ownerId: "o-b2",
        threadId: "t-b2",
      });
      await emptyWorld.backend.leases.openErasure({
        jobId: "j-b2",
        selector: { kind: ErasureKind.Thread, tenantId: TENANT, threadId: "t-b2" },
        options: "{}",
      });
      const b2c = await emptyWorld.backend.leases.claimErasure("j-b2", minutes(1));
      if (b2c === undefined) throw new Error("expected claim");
      const markAt = emptyWorld.backend.clock.now().getTime() + seconds(65);
      await emptyWorld.backend.leases.saveErasureState(
        b2c,
        {
          status: ErasureStatus.Erasing,
          state: JSON.stringify({
            cancelled: 0,
            stores: {},
            unfinishedUndo: [],
            markedAt: markAt,
            isOwnErased: true,
          }),
        },
        minutes(1),
      );
      await emptyWorld.backend.leases.openErasure({
        jobId: "j-parent-empty",
        selector: { kind: ErasureKind.Thread, tenantId: TENANT, threadId: "t-empty" },
        options: "{}",
      });
      const pc = await emptyWorld.backend.leases.claimErasure("j-parent-empty", minutes(1));
      if (pc === undefined) throw new Error("expected claim");
      await emptyWorld.backend.leases.saveErasureState(
        pc,
        {
          status: ErasureStatus.Erasing,
          state: JSON.stringify({
            cancelled: 0,
            stores: {},
            unfinishedUndo: [],
            isOwnErased: true,
            forks: [{ threadId: "t-b2", jobId: "j-b2", isErased: false }],
          }),
        },
        minutes(1),
      );
      await emptyWorld.backend.clock.advance(seconds(66));
      await swept(emptyWorld.surface, { onFailure: () => undefined });
      expect((await erasureStatusIn(emptyWorld.surface, "j-parent-empty"))?.status).not.toBe(
        EraseStatus.Completed,
      );
      await emptyWorld.backend.clock.advance(seconds(60));
      await swept(emptyWorld.surface, { onFailure: () => undefined });
      expect((await erasureStatusIn(emptyWorld.surface, "j-parent-empty"))?.status).toBe(
        EraseStatus.Completed,
      );
      expect(control.running.size).toBe(0);
    });
  },
);

const sent: string[] = [];
const gatePauseIds: string[] = [];
const world = { shipFails: false, ownFee: false };

class NoStockError extends Error {}
class OrderDto {
  @Text({ prompt: "the order" })
  orderId!: string;
}
class ApprovalDto {
  @Bool({ prompt: "whether approved" })
  approved!: boolean;
}
const writes = { effect: "idempotent", timeout: hours(1), input: { order: OrderDto } } as const;

const runEffect = (idempotency: Idempotency, op: string, key: string): Promise<unknown> =>
  idempotency.runOnce({
    name: op,
    key: `${op}:${key}`,
    fingerprint: { op, key },
    ttl: Ttl.Forever,
    execute: () => {
      sent.push(`run:${op}:${key}`);
      return Promise.resolve({ done: op });
    },
  });

const sendEffect = (idempotency: Idempotency, op: string, key: string): Promise<unknown> =>
  idempotency.sendOnce({
    name: op,
    key: `${op}:${key}`,
    target: "payments",
    operation: op,
    request: { key },
    send: () => {
      sent.push(`send:${op}:${key}`);
      return Promise.resolve({ done: op });
    },
    timeout: minutes(2),
    ttl: Ttl.Forever,
    recovery: OutboundRecovery.permanentLookup(() => Reconciliation.completed({ done: op })),
  });

@Action({
  ...writes,
  name: "rf-refund-action",
  description: "Refunds runOnce",
  deps: [Idempotency],
})
class RfRefundAction {
  constructor(private readonly idempotency: Idempotency) {}
  async execute({ order }: { order: OrderDto }): Promise<void> {
    await runEffect(this.idempotency, "refund", order.orderId);
  }
}

@Action({
  ...writes,
  name: "rf-charge-action",
  description: "Charges runOnce",
  deps: [Idempotency],
  compensateWith: RfRefundAction,
})
class RfChargeAction {
  constructor(private readonly idempotency: Idempotency) {}
  async execute({ order }: { order: OrderDto }): Promise<void> {
    await runEffect(this.idempotency, "charge", order.orderId);
    if (world.ownFee) await runEffect(this.idempotency, "fee", order.orderId);
  }
}

@Action({
  ...writes,
  name: "sf-refund-action",
  description: "Refunds sendOnce",
  deps: [Idempotency],
})
class SfRefundAction {
  constructor(private readonly idempotency: Idempotency) {}
  async execute({ order }: { order: OrderDto }): Promise<void> {
    await sendEffect(this.idempotency, "refund", order.orderId);
  }
}

@Action({
  ...writes,
  name: "sf-charge-action",
  description: "Charges sendOnce",
  deps: [Idempotency],
  compensateWith: SfRefundAction,
})
class SfChargeAction {
  constructor(private readonly idempotency: Idempotency) {}
  async execute({ order }: { order: OrderDto }): Promise<void> {
    await sendEffect(this.idempotency, "charge", order.orderId);
    if (world.ownFee) await sendEffect(this.idempotency, "fee", order.orderId);
  }
}

@Action({
  name: "check-action",
  description: "Ends or fails",
  effect: "read-only",
  timeout: hours(1),
  input: { order: OrderDto },
  output: OrderDto,
})
class CheckAction {
  execute(): OrderDto {
    if (world.shipFails) throw new NoStockError("no stock");
    return { orderId: "ok" };
  }
}

@Action({
  name: "check-approved-action",
  description: "Ends or fails after approval",
  effect: "read-only",
  timeout: hours(1),
  input: { order: OrderDto, approval: ApprovalDto },
  output: OrderDto,
})
class CheckApprovedAction {
  execute({ order }: { order: OrderDto }): OrderDto {
    if (world.shipFails) throw new NoStockError("no stock");
    return { orderId: order.orderId };
  }
}

@ExternalTask({
  name: "gate-external-task",
  description: "Asks a manager",
  input: OrderDto,
  output: ApprovalDto,
  respondent: PauseRespondent.Delegate,
  timeout: days(2),
})
class GateExternalTask {}

@Channel({
  name: "gate-channel",
  description: "Asks the manager",
  target: GateExternalTask,
  ttl: days(2),
})
class GateChannel {
  send({ pauseId }: ChannelAsk<GateExternalTask>): Promise<ChannelOutcome<GateExternalTask>> {
    gatePauseIds.push(pauseId);
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

const lasting = { version: "1.0.0", runTtl: days(7), historyTtl: Ttl.Forever } as const;

@WorkflowStart({ name: "rf-workflow-start", description: "s", input: OrderDto })
class RfStart {}
@WorkflowFinish({ name: "rf-workflow-finish", description: "f", output: OrderDto })
class RfFinish {}
@Workflow({
  ...lasting,
  name: "rf-workflow",
  flow: [onStart(RfStart).toAction(RfChargeAction).toAction(CheckAction).toFinish(RfFinish)],
})
class RfWorkflow {}

@WorkflowStart({ name: "rf-asked-workflow-start", description: "s", input: OrderDto })
class RfAskedStart {}
@WorkflowFinish({ name: "rf-asked-workflow-finish", description: "f", output: OrderDto })
class RfAskedFinish {}
@Workflow({
  ...lasting,
  name: "rf-asked-workflow",
  flow: [
    onStart(RfAskedStart)
      .toAction(RfChargeAction)
      .toExternalTask(GateExternalTask)
      .toAction(CheckApprovedAction)
      .toFinish(RfAskedFinish),
  ],
})
class RfAskedWorkflow {}

@WorkflowStart({ name: "sf-asked-workflow-start", description: "s", input: OrderDto })
class SfAskedStart {}
@WorkflowFinish({ name: "sf-asked-workflow-finish", description: "f", output: OrderDto })
class SfAskedFinish {}
@Workflow({
  ...lasting,
  name: "sf-asked-workflow",
  flow: [
    onStart(SfAskedStart)
      .toAction(SfChargeAction)
      .toExternalTask(GateExternalTask)
      .toAction(CheckApprovedAction)
      .toFinish(SfAskedFinish),
  ],
})
class SfAskedWorkflow {}

@Application({
  name: "fork-review-sqlite-application",
  version: "1.0.0",
  storage: sqliteTestStorage(),
  retention: { executionRecords: hours(24) },
  workflows: [RfWorkflow, RfAskedWorkflow, SfAskedWorkflow],
  channels: [GateChannel],
  budgets: TEST_BUDGETS,
})
class ReviewSqliteApplication {}

sqliteFilePerTest();
type App = Awaited<ReturnType<typeof createAppWith>>;
const opened: App[] = [];
const openApp = async (): Promise<App> => {
  const app = await createAppWith(ReviewSqliteApplication, {
    registersBuild: true,
    processEnv: {
      AGBOSS_SQLITE_TEST_IDEMPOTENCY: "a-review-idempotency-secret-0123456789",
      get AGBOSS_SQLITE_TEST_PATH(): string | undefined {
        return process.env.AGBOSS_SQLITE_TEST_PATH;
      },
    },
  });
  opened.push(app);
  return app;
};
afterEach(async () => {
  sent.length = 0;
  gatePauseIds.length = 0;
  Object.assign(world, { shipFails: false, ownFee: false });
  for (const app of opened.splice(0)) await app.close();
});

async function forkedLive(
  app: App,
  executionId: string,
  fromStep: string,
  extra: Record<string, unknown> = {},
) {
  const request = { executionId, fromStep, dryRun: false, ...extra } as const;
  const refusal: unknown = await app
    .fork({ ...request, acknowledgeNonIdempotentEffects: [] })
    .catch((error: unknown) => error);
  if (!(refusal instanceof ForkError.UnacknowledgedEffects)) throw refusal;
  return app.fork({ ...request, acknowledgeNonIdempotentEffects: refusal.effects });
}

describe("live-fork review on SQLite: runOnce, sendOnce, third fork, rights", () => {
  it("runOnce: finished source, fork fails -> no refund; mixed step -> held naming both sides", async () => {
    const app = await openApp();
    const s1 = await execute(app, RfStart, { orderId: "r1" });
    world.shipFails = true;
    await expect(forkedLive(app, s1.executionId, "rf-charge-action")).rejects.toThrow("no stock");
    expect(sent).toEqual(["run:charge:r1"]);
    expect((await app.listHeld()).items).toEqual([]);

    world.shipFails = false;
    const s2 = await execute(app, RfStart, { orderId: "r2" });
    world.shipFails = true;
    world.ownFee = true;
    await forkedLive(app, s2.executionId, "rf-charge-action").catch(() => undefined);
    expect(sent).toEqual(["run:charge:r1", "run:charge:r2", "run:fee:r2"]);
    expect((await app.listHeld()).items).toMatchObject([
      {
        unknownEffects: [
          {
            name: "rf-charge-action",
            mixed: { own: ["fee"], others: [{ name: "charge", executionId: s2.executionId }] },
          },
        ],
      },
    ]);
  });

  it("runOnce: resting source, fork relies, source cancels -> held; third fork is refused with effect-undone", async () => {
    const app = await openApp();
    const source = await execute(app, RfAskedStart, { orderId: "r3" });
    const f1 = await forkedLive(app, source.executionId, "rf-charge-action");
    expect(f1.status).toBe("paused");

    await expect(app.cancel(source.threadId)).rejects.toMatchObject({
      code: "execution.hold-undo-blocked",
    });
    expect(sent).toEqual(["run:charge:r3"]);

    // a new fork C must NOT be given the effect after A's undo was refused
    await expect(forkedLive(app, source.executionId, "rf-charge-action")).rejects.toMatchObject({
      code: "idempotency.effect-undone",
    });
    expect(sent).toEqual(["run:charge:r3"]);
  });

  it("sendOnce on SQLite: resting source cancels first -> refunds once, fork gets effect-undone", async () => {
    const app = await openApp();
    const source = await execute(app, SfAskedStart, { orderId: "s1" });
    await app.cancel(source.threadId);
    expect(sent).toEqual(["send:charge:s1", "send:refund:s1"]);

    await expect(forkedLive(app, source.executionId, "sf-charge-action")).rejects.toMatchObject({
      code: "idempotency.effect-undone",
    });
    expect(sent).toEqual(["send:charge:s1", "send:refund:s1"]);
  });

  it("sendOnce on SQLite: wrong owner cannot fork resting source, and approval cannot be skipped", async () => {
    const app = await openApp();
    const source = await execute(app, SfAskedStart, { orderId: "s2" }, { ownerId: "alice" });
    await expect(
      app.fork({
        executionId: source.executionId,
        fromStep: "sf-charge-action",
        ownerId: "bob",
        dryRun: false,
      }),
    ).rejects.toMatchObject({ code: "fork.source-not-found" });

    // after resuming the gate approval, the source's own owner still cannot live-fork past it
    const pauseId = gatePauseIds.at(-1) ?? "";
    await app.resume(
      { pauseId, decision: { approved: true } },
      { tenantId: "default", actor: { id: "manager" } },
    );
    await expect(
      app.fork({
        executionId: source.executionId,
        fromStep: "check-approved-action",
        ownerId: "alice",
        dryRun: false,
        acknowledgeNonIdempotentEffects: [],
      }),
    ).rejects.toMatchObject({ code: "fork.live-after-approval" });
  });
});
