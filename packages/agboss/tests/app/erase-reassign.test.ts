/**
 * #1471 (Decision 136) — `app.eraseData({ actorId }, { reassignOpenPausesTo })` on a real application: an open pause
 * whose one assignee is the erased actor moves to `reassignOpenPausesTo` on the same target and channel, as the system
 * actor `system:erasure` and past the target's `permitReassign` (which refuses an operator's own reassignment); the
 * moved pauses are said in the report; the public `app.reassignPause` keeps its guard.
 */
import { describe, expect } from "vitest";
import { Application } from "../../src/application/application.js";
import { ChannelOutcome } from "../../src/channels/channel-outcome.js";
import type { PauseAssignee } from "../../src/channels/pause-contexts.js";
import { ExternalTask } from "../../src/channels/pause-targets.js";
import { Channel } from "../../src/components/decorators.js";
import { Action } from "../../src/flow/decorators/action.js";
import { Workflow } from "../../src/flow/decorators/workflow.js";
import { WorkflowFinish } from "../../src/flow/decorators/workflow-finish.js";
import { WorkflowStart } from "../../src/flow/decorators/workflow-start.js";
import { PauseError, Ttl } from "../../src/index.js";
import { EraseStatus } from "../../src/app/erase-types.js";
import { PausedExecutionRepository } from "../../src/infrastructure/paused-execution.repository.js";
import { PauseRespondent } from "../../src/pause/respondent.js";
import { testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { days, hours, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import {
  ExpiryDecisionDto,
  ExpiryDoneDto,
  ExpiryOrderDto,
} from "../flow/fixtures/expiry.fixture.js";
import { onStart } from "../flow/fixtures/paths.js";
import { execute } from "../helpers/flow.js";

const ACTOR = "emp-7";
const sent: string[] = [];
/** Whether the guarded target lets an operator reassign: it does while a test sets the pause up, not after. */
const gate = { allowed: true };

/** A delegate's task whose `permitReassign` is the gate above. */
@ExternalTask({
  name: "reassign-guarded-external-task",
  description: "Finance approves",
  input: ExpiryOrderDto,
  output: ExpiryDecisionDto,
  respondent: PauseRespondent.Delegate,
  timeout: hours(24),
})
class GuardedTask {
  permitAnswer(): boolean {
    return true;
  }
  permitTimeoutChange(): boolean {
    return true;
  }
  permitReassign(): boolean {
    return gate.allowed;
  }
}

/** An owner's task: the thread's owner answers, no channel is asked. */
@ExternalTask({
  name: "reassign-owner-external-task",
  description: "The owner approves",
  input: ExpiryOrderDto,
  output: ExpiryDecisionDto,
  respondent: PauseRespondent.Owner,
  timeout: hours(24),
})
class OwnerTask {}

const channelOf = (target: new () => object, name: string) => {
  @Channel({ name, description: "Asks", target, ttl: days(1) })
  class AskChannel {
    readonly verifies = { groups: true, orgs: true };

    send(ask: { pauseId: string }) {
      sent.push(ask.pauseId);
      return Promise.resolve(ChannelOutcome.awaitReply());
    }
  }
  return AskChannel;
};

@WorkflowStart({ name: "reassign-workflow-start", description: "An order", input: ExpiryOrderDto })
class OrderStart {}

@WorkflowStart({
  name: "reassign-owner-workflow-start",
  description: "An owner's order",
  input: ExpiryOrderDto,
})
class OwnerStart {}

@WorkflowFinish({ name: "reassign-workflow-finish", description: "Done", output: ExpiryDoneDto })
class OrderFinish {}

@Action({
  timeout: seconds(30),
  name: "record-reassign-action",
  description: "Records",
  effect: "read-only",
  input: { order: ExpiryOrderDto, decision: ExpiryDecisionDto },
  output: ExpiryDoneDto,
})
class RecordAction {
  execute({ order }: { order: ExpiryOrderDto }): Promise<ExpiryDoneDto> {
    return Promise.resolve({ status: order.orderId });
  }
}

@Workflow({
  defaults: { actions: { timeout: seconds(30) } },
  name: "reassign-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.None,
  flow: [
    onStart(OrderStart).toExternalTask(GuardedTask).toAction(RecordAction).toFinish(OrderFinish),
  ],
})
class OrderFlow {}

@Workflow({
  defaults: { actions: { timeout: seconds(30) } },
  name: "reassign-owner-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.None,
  flow: [
    onStart(OwnerStart).toExternalTask(OwnerTask).toAction(RecordAction).toFinish(OrderFinish),
  ],
})
class OwnerFlow {}

@Application({
  name: "erase-reassign-application",
  version: "1.0.0",
  workflows: [OrderFlow, OwnerFlow],
  providers: [channelOf(GuardedTask, "reassign-guarded-channel")],
  budgets: TEST_BUDGETS,
})
class ReassignApplication {}

const test = testWith(ReassignApplication);
const operator = { actor: { id: "operator-1" } };

/** An order's pause, open with `assignees` as its addressees. */
async function openedFor(app: TestApp, assignees: readonly PauseAssignee[]): Promise<string> {
  sent.length = 0;
  gate.allowed = true;
  await execute(app, OrderStart, { orderId: "o-1" }, { threadId: "t-1" });
  const pauseId = sent[0] ?? "";
  await app.reassignPause({ pauseId, assignees: [...assignees] }, operator);
  gate.allowed = false;
  return pauseId;
}

describe("#1471 Decision 136: the pauses an actor's erasure moves", () => {
  test("moves a pause whose one assignee is the actor, past the target's refusal, as the system actor", async ({
    app,
  }) => {
    await openedFor(app, [ACTOR]);
    const refused = await app
      .reassignPause({ pauseId: sent[0] ?? "", assignees: ["emp-9"] }, operator)
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(refused).toBeInstanceOf(PauseError.PermissionDenied);

    const report = await app.eraseData({ actorId: ACTOR }, { reassignOpenPausesTo: "emp-9" });

    expect(report.status).toBe(EraseStatus.Completed);
    expect(report.notices).toContain(
      "1 open pause reassigned to reassignOpenPausesTo as system:erasure (the target's permitReassign was bypassed): the erased actor was its one assignee",
    );
    expect(JSON.stringify(report)).not.toContain(ACTOR);
    const moved = await app
      .resolve(PausedExecutionRepository)
      .findByTenantIdAndPauseId("default", sent[0] ?? "");
    expect(moved?.assignees).toStrictEqual(["emp-9"]);
    const text = JSON.stringify(moved?.trail);
    expect(text).toContain("system:erasure");
    expect(text).not.toContain(ACTOR);
    expect((await app.erasureStatus(report.jobId))?.notices).toStrictEqual(report.notices);
  });

  test("#1520: keeps the groups and the organisation the pause is for: only the person is replaced", async ({
    app,
  }) => {
    const pauseId = await openedFor(app, [{ id: ACTOR, orgId: "T1" }, { group: "finance" }]);
    const store = app.resolve(PausedExecutionRepository);
    expect(await store.findByTenantIdAndPauseId("default", pauseId)).toMatchObject({
      assignees: [ACTOR],
      assigneeGroups: ["finance"],
      assigneeOrgId: "T1",
    });

    const report = await app.eraseData({ actorId: ACTOR }, { reassignOpenPausesTo: "emp-9" });

    expect(report.status).toBe(EraseStatus.Completed);
    const [open, ...others] = (await app.listPauses()).items;
    expect(others).toEqual([]);
    expect(open).toMatchObject({
      assignees: ["emp-9"],
      assigneeGroups: ["finance"],
      assigneeOrgId: "T1",
    });
  });

  test("leaves a pause the actor shares with another assignee, and says nothing of moving it", async ({
    app,
  }) => {
    await openedFor(app, [ACTOR, "emp-8"]);
    const report = await app.eraseData({ actorId: ACTOR }, { reassignOpenPausesTo: "emp-9" });
    expect(report.notices).toHaveLength(1);
    const kept = await app
      .resolve(PausedExecutionRepository)
      .findByTenantIdAndPauseId("default", sent[0] ?? "");
    expect(kept?.assignees).toStrictEqual([report.selector.actorPseudonym, "emp-8"]);
  });

  test("refuses a request with no destination for a pause the actor alone could answer, and changes nothing", async ({
    app,
  }) => {
    await openedFor(app, [ACTOR]);
    await expect(app.eraseData({ actorId: ACTOR })).rejects.toMatchObject({
      code: "erasure.blocked-by-open-pauses",
    });
    const kept = await app
      .resolve(PausedExecutionRepository)
      .findByTenantIdAndPauseId("default", sent[0] ?? "");
    expect(kept?.assignees).toStrictEqual([ACTOR]);
  });

  test("moves an owner's pause the same way: no channel is asked, the owner's own thread stays", async ({
    app,
  }) => {
    const result = await execute(
      app,
      OwnerStart,
      { orderId: "o-2" },
      { threadId: "t-2", ownerId: "u-1" },
    );
    const [pending] = result.pending;
    const pauseId = await pauseIdOf(app, "t-2");
    expect(pending).toBeDefined();
    await app.reassignPause({ pauseId, assignees: [ACTOR] }, { ownerId: "u-1" });

    const report = await app.eraseData({ actorId: ACTOR }, { reassignOpenPausesTo: "emp-9" });

    expect(report.status).toBe(EraseStatus.Completed);
    expect(report.notices.join(" ")).toContain("1 open pause reassigned");
    const moved = await app
      .resolve(PausedExecutionRepository)
      .findByTenantIdAndPauseId("default", pauseId);
    expect(moved?.assignees).toStrictEqual(["emp-9"]);
  });
});

/** The id of the one open pause of a thread. */
async function pauseIdOf(app: TestApp, threadId: string): Promise<string> {
  const run = await app
    .resolve(PausedExecutionRepository)
    .findByTenantIdAndThreadId("default", threadId);
  return run?.run.pending[0]?.pauseId ?? "";
}
