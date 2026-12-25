import { afterEach, describe, expect } from "vitest";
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
import { Bool, Text } from "../../../src/dto/index.js";
import { PauseRespondent } from "../../../src/pause/respondent.js";
import { testWith, type TestApp } from "../../../src/testing/index.js";
import { days, hours, minutes } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { execute, onStart, toAction } from "../../helpers/flow.js";

/**
 * What a live fork undoes (#1621): only its own effects. A payment its step was given from the source, under a business key, is
 * the source's: a fork that fails leaves it; a step that also paid something of its own is not undone, and holds the fork.
 */

const sent: string[] = [];
const world = { shipFails: false, ownFee: false };
afterEach(() => {
  sent.length = 0;
  Object.assign(world, { shipFails: false, ownFee: false });
});

class NoStockError extends Error {}
class OrderDto {
  @Text({ prompt: "the order" })
  orderId!: string;
}
const writes = { effect: "idempotent", timeout: hours(1), input: { order: OrderDto } } as const;
const once = (idempotency: Idempotency, operation: string, key: string): Promise<unknown> =>
  idempotency.sendOnce({
    name: operation,
    key: `${operation}:${key}`,
    target: "payments",
    operation,
    request: { key },
    send: () => {
      sent.push(`${operation}:${key}`);
      return Promise.resolve({ done: operation });
    },
    timeout: minutes(2),
    ttl: Ttl.Forever,
    recovery: OutboundRecovery.permanentLookup(() => Reconciliation.completed({ done: operation })),
  });

@Action({ ...writes, name: "refund-action", description: "Refunds", deps: [Idempotency] })
class RefundAction {
  constructor(private readonly idempotency: Idempotency) {}
  async execute({ order }: { order: OrderDto }): Promise<void> {
    await once(this.idempotency, "refund", order.orderId);
  }
}
@Action({
  ...writes,
  name: "charge-action",
  description: "Charges",
  deps: [Idempotency],
  compensateWith: RefundAction,
})
class ChargeAction {
  constructor(private readonly idempotency: Idempotency) {}
  async execute({ order }: { order: OrderDto }): Promise<void> {
    await once(this.idempotency, "charge", order.orderId);
    if (world.ownFee) await once(this.idempotency, "fee", order.orderId);
  }
}
@Action({
  name: "ship-check-action",
  description: "Ends the order, or fails",
  effect: "read-only",
  timeout: hours(1),
  input: { order: OrderDto },
  output: OrderDto,
})
class ShipCheckAction {
  execute(): OrderDto {
    if (world.shipFails) throw new NoStockError("no stock");
    return { orderId: "shipped" };
  }
}
class ApprovalDto {
  @Bool({ prompt: "whether it goes on" })
  approved!: boolean;
}
@ExternalTask({
  name: "approve-external-task",
  description: "Asks a manager",
  input: OrderDto,
  output: ApprovalDto,
  respondent: PauseRespondent.Delegate,
  timeout: days(2),
})
class ApproveExternalTask {}
@Channel({
  name: "approve-channel",
  description: "Asks the manager",
  target: ApproveExternalTask,
  ttl: days(2),
})
class ApproveChannel {
  send(_ask: ChannelAsk<ApproveExternalTask>): Promise<ChannelOutcome<ApproveExternalTask>> {
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}
@Action({
  name: "ship-approved-action",
  description: "Ends the approved order",
  effect: "read-only",
  timeout: hours(1),
  input: { order: OrderDto, approval: ApprovalDto },
  output: OrderDto,
})
class ShipApprovedAction {
  execute({ order }: { order: OrderDto }): OrderDto {
    return { orderId: order.orderId };
  }
}
/** The other work of a side path: it is done whether or not something was undone before it. */
@Action({ ...writes, name: "tell-action", description: "Tells the customer", deps: [Idempotency] })
class TellAction {
  constructor(private readonly idempotency: Idempotency) {}
  async execute({ order }: { order: OrderDto }): Promise<void> {
    await once(this.idempotency, "tell", order.orderId);
  }
}

const lasting = { version: "1.0.0", runTtl: days(7), historyTtl: Ttl.Forever } as const;
const startOf = (name: string): ReturnType<typeof WorkflowStart> =>
  WorkflowStart({ name: `${name}-start`, description: "An order", input: OrderDto });
const finishOf = (name: string): ReturnType<typeof WorkflowFinish> =>
  WorkflowFinish({ name: `${name}-finish`, description: "Shipped", output: OrderDto });

@startOf("pay-workflow")
class PayStart {}
@finishOf("pay-workflow")
class PayFinish {}
@Workflow({
  ...lasting,
  name: "pay-workflow",
  flow: [onStart(PayStart).toAction(ChargeAction).toAction(ShipCheckAction).toFinish(PayFinish)],
})
class PayWorkflow {}

@startOf("asked-workflow")
class AskedStart {}
@finishOf("asked-workflow")
class AskedFinish {}
@Workflow({
  ...lasting,
  name: "asked-workflow",
  flow: [
    onStart(AskedStart)
      .toAction(ChargeAction)
      .toExternalTask(ApproveExternalTask)
      .toAction(ShipApprovedAction)
      .toFinish(AskedFinish),
  ],
})
class AskedWorkflow {}

@startOf("charge-workflow")
class ChargeStart {}
@finishOf("charge-workflow")
class ChargeFinish {}
@Workflow({
  ...lasting,
  name: "charge-workflow",
  flow: [onStart(ChargeStart).toAction(ChargeAction).toFinish(ChargeFinish)],
})
class ChargeWorkflow {}
@startOf("parent-workflow")
class ParentStart {}
@finishOf("parent-workflow")
class ParentFinish {}
@Workflow({
  ...lasting,
  name: "parent-workflow",
  flow: [
    onStart(ParentStart)
      .toWorkflow(ChargeWorkflow)
      .toAction(ShipCheckAction)
      .toFinish(ParentFinish),
  ],
})
class ParentWorkflow {}

@startOf("side-workflow")
class SideStart {}
@finishOf("side-workflow")
class SideFinish {}
@Workflow({
  ...lasting,
  name: "side-workflow",
  flow: [
    onStart(SideStart)
      .toAction(ChargeAction)
      .toAction(ShipCheckAction)
      .onError(NoStockError, toAction(RefundAction).toAction(TellAction).toFinish(SideFinish))
      .toFinish(SideFinish),
  ],
})
class SideWorkflow {}

@Application({
  name: "fork-undo-application",
  version: "1.0.0",
  retention: { executionRecords: hours(24) },
  workflows: [PayWorkflow, AskedWorkflow, ChargeWorkflow, ParentWorkflow, SideWorkflow],
  channels: [ApproveChannel],
  budgets: TEST_BUDGETS,
})
class PayApplication {}

const test = testWith(PayApplication);

/** A live fork by somebody who names exactly what it says it can write. */
async function forkedLive(app: TestApp, executionId: string, fromStep = "charge-action") {
  const request = { executionId, fromStep, dryRun: false } as const;
  const refusal: unknown = await app
    .fork({ ...request, acknowledgeNonIdempotentEffects: [] })
    .catch((error: unknown) => error);
  if (!(refusal instanceof ForkError.UnacknowledgedEffects)) throw refusal;
  return app.fork({ ...request, acknowledgeNonIdempotentEffects: refusal.effects });
}

const heldOf = async (app: TestApp) => (await app.listHeld()).items;

describe("a fork of a finished source that paid", () => {
  test("fails: the payment is not refunded, nothing is held", async ({ app }) => {
    const { executionId } = await execute(app, PayStart, { orderId: "o1" });
    expect(sent).toEqual(["charge:o1"]);
    world.shipFails = true;

    await expect(forkedLive(app, executionId)).rejects.toThrow("no stock");

    expect(sent).toEqual(["charge:o1"]);
    expect(await heldOf(app)).toEqual([]);
  });

  test("paid in a child: the fork's child is given it, the fork fails, no refund", async ({
    app,
  }) => {
    const { executionId } = await execute(app, ParentStart, { orderId: "o2" });
    world.shipFails = true;

    await expect(forkedLive(app, executionId, "charge-workflow")).rejects.toThrow("no stock");

    expect(sent).toEqual(["charge:o2"]);
    expect(await heldOf(app)).toEqual([]);
  });

  test("refunds on a side path: the refund is skipped, the rest of the side path is done", async ({
    app,
  }) => {
    const { executionId } = await execute(app, SideStart, { orderId: "o3" });
    world.shipFails = true;

    const forked = await forkedLive(app, executionId);

    expect(forked.status).toBe("finished");
    expect(sent).toEqual(["charge:o3", "tell:o3"]);
    expect(await heldOf(app)).toEqual([]);
  });

  test("paid something of its own in the same step: nothing is refunded, both sides are named, and a person ends it", async ({
    app,
  }) => {
    const { executionId } = await execute(app, PayStart, { orderId: "o4" });
    Object.assign(world, { shipFails: true, ownFee: true });

    await forkedLive(app, executionId).catch(() => undefined);

    expect(sent).toEqual(["charge:o4", "fee:o4"]);
    const [held, ...more] = await heldOf(app);
    expect(more).toEqual([]);
    expect(held).toMatchObject({
      unknownEffects: [
        {
          name: "charge-action",
          mixed: { own: ["fee"], others: [{ name: "charge", executionId }] },
        },
      ],
    });
    await app.liftHold({ threadId: held?.threadId ?? "" });
    expect(await heldOf(app)).toEqual([]);
    expect(sent).toEqual(["charge:o4", "fee:o4"]);
  });
});

describe("a fork of a source that rests, and can still undo its payment", () => {
  test("the fork is given the payment, then the source is cancelled: no refund, a person is asked; the fork's own cancel refunds nothing either", async ({
    app,
  }) => {
    const source = await execute(app, AskedStart, { orderId: "o5" });
    const forked = await forkedLive(app, source.executionId);
    expect(forked.status).toBe("paused");

    await expect(app.cancel(source.threadId)).rejects.toMatchObject({
      code: "execution.hold-undo-blocked",
    });

    expect(sent).toEqual(["charge:o5"]);
    const held = await heldOf(app);
    expect(held).toMatchObject([
      {
        threadId: source.threadId,
        unknownEffects: [
          { mixed: { reliedOn: [{ name: "charge", executionIds: [forked.executionId] }] } },
        ],
      },
    ]);

    await app.cancel(forked.threadId);
    expect(sent).toEqual(["charge:o5"]);
    expect(await heldOf(app)).toHaveLength(1);
  });

  test("the source is cancelled first: it refunds once, and a fork is refused the payment, with nothing sent", async ({
    app,
  }) => {
    const source = await execute(app, AskedStart, { orderId: "o6" });
    await app.cancel(source.threadId);
    expect(sent).toEqual(["charge:o6", "refund:o6"]);

    await expect(forkedLive(app, source.executionId)).rejects.toMatchObject({
      code: "idempotency.effect-undone",
    });

    expect(sent).toEqual(["charge:o6", "refund:o6"]);
    expect(await heldOf(app)).toEqual([]);
  });
});
