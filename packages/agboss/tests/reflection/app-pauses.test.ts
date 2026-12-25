/** #1664 AC1: the rollups of a real application count the approvals its runs opened, a person declined and nobody answered. */
import { describe, expect, it, vi } from "vitest";
import { ReflectionRollupRepository } from "../../src/stores/index.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import { callTool, replyWith } from "../../src/testing/index.js";
import { ScriptBook } from "../../src/testing/script-book.js";
import { createScriptedGateway } from "../../src/testing/scripted-gateway.js";
import {
  ApprovalDesk,
  ChatStart,
  Refund,
  RefundsApplication,
} from "../channels/approval.workflow.js";
import { execute } from "../helpers/flow.js";

const TENANT = { tenantId: "default" } as const;
const dana = { actor: { id: "dana" } };

const asksRefund = () => callTool(Refund, { orderId: "A-1" });
const isDone = () => replyWith("Done.");
/** The clerk's turns when each run is answered before the next one starts. */
const oneByOne = (runs: number) =>
  Array.from({ length: runs }, () => [asksRefund(), isDone()]).flat();

/** The refunds application whose clerk asks for one refund per run. */
async function refunds(runs: number, turns = oneByOne(runs)) {
  const book = new ScriptBook();
  book.scriptOf("agent:clerk-agent").thenReturn(...turns);
  const app = await createTestAppWith(RefundsApplication, {
    processEnv: {},
    gateway: createScriptedGateway(book),
  });
  const desk = app.resolve(ApprovalDesk);
  const ask = async () => {
    const paused = await execute(app, ChatStart, { text: "refund order A-1" });
    const pauseId = desk.posted.at(-1)?.pauseId ?? "";
    return { executionId: paused.executionId, threadId: paused.threadId, pauseId };
  };
  return { app, ask };
}

describe("#1664: the approvals of an application's runs", () => {
  it("counts an approval at its agent, and samples nothing", async () => {
    const { app, ask } = await refunds(1);
    const { pauseId } = await ask();
    await app.resume({ pauseId, decision: { approved: true } }, dana);

    const { workflows } = await app.reflection.summarize(TENANT);

    expect(workflows[0]?.nodes["clerk-agent"]).toMatchObject({
      pauseOpened: 1,
      pauseExpiredOrAbandoned: 0,
      toolApprovalsDeclinedOrEdited: 0,
    });
    expect(await app.reflection.listAnomalies({ ...TENANT, limit: 5 })).toEqual([]);
    await app.close();
  });

  it("counts and samples a declined approval, without a word of what the person said", async () => {
    const { app, ask } = await refunds(1);
    const { executionId, pauseId } = await ask();
    await app.resume({ pauseId, decision: { approved: false, reason: "over the limit" } }, dana);

    const { workflows } = await app.reflection.summarize(TENANT);

    expect(workflows[0]?.nodes["clerk-agent"]).toMatchObject({
      pauseOpened: 1,
      toolApprovalsDeclinedOrEdited: 1,
    });
    const samples = await app.reflection.listAnomalies({ ...TENANT, limit: 5 });
    expect(samples).toMatchObject([
      { executionId, bucketKind: "tool-approval-intervention", primaryNode: "clerk-agent" },
    ]);
    const sample = await app.reflection.getSample({ ...TENANT, executionId });
    expect(JSON.stringify(sample)).not.toContain("over the limit");
    await app.close();
  });

  it("counts and samples the approval of a run cancelled while it waited", async () => {
    const { app, ask } = await refunds(1);
    const { executionId, threadId } = await ask();
    await app.cancel(threadId);

    const { totals, workflows } = await app.reflection.summarize(TENANT);

    expect(totals).toMatchObject({ totalRuns: 1, cancelledRuns: 1 });
    expect(workflows[0]?.nodes["clerk-agent"]).toMatchObject({
      pauseOpened: 1,
      pauseExpiredOrAbandoned: 1,
    });
    expect(await app.reflection.listAnomalies({ ...TENANT, limit: 5 })).toMatchObject([
      { executionId, bucketKind: "incident-or-abandoned-pause", primaryNode: "clerk-agent" },
    ]);
    await app.close();
  });
});

describe("#1664: the pauses of an application as they open and close", () => {
  const countsOf = async (app: Awaited<ReturnType<typeof refunds>>["app"]) => {
    const { totals } = await app.reflection.summarize(TENANT);
    const { totalRuns, pausesOpened, pausesClosed } = totals;
    return { totalRuns, pausesOpened, pausesClosed };
  };

  it("shows a pause while it waits, and its close with the answer, each once when the run has ended too", async () => {
    // both runs ask before the first one is answered
    const { app, ask } = await refunds(2, [asksRefund(), asksRefund(), isDone()]);
    const { pauseId } = await ask();
    await ask();
    expect(await countsOf(app)).toEqual({ totalRuns: 0, pausesOpened: 2, pausesClosed: 0 });

    await app.resume({ pauseId, decision: { approved: true } }, dana);

    expect(await countsOf(app)).toEqual({ totalRuns: 1, pausesOpened: 2, pausesClosed: 1 });
    await app.close();
  });

  it("closes the pause of a cancelled run", async () => {
    const { app, ask } = await refunds(1);
    const { threadId } = await ask();

    await app.cancel(threadId);

    expect(await countsOf(app)).toEqual({ totalRuns: 1, pausesOpened: 1, pausesClosed: 1 });
    await app.close();
  });

  it("the end of a run counts the pauses whose own writes failed", async () => {
    const { app, ask } = await refunds(1);
    const store = app.resolve(ReflectionRollupRepository);
    const write = store.recordRunDelta.bind(store);
    let isDown = true;
    vi.spyOn(store, "recordRunDelta").mockImplementation((delta, sample) =>
      isDown ? Promise.reject(new Error("down")) : write(delta, sample),
    );
    const { pauseId } = await ask();
    expect(await countsOf(app)).toEqual({ totalRuns: 0, pausesOpened: 0, pausesClosed: 0 });

    isDown = false;
    await app.resume({ pauseId, decision: { approved: true } }, dana);

    expect(await countsOf(app)).toEqual({ totalRuns: 1, pausesOpened: 1, pausesClosed: 1 });
    await app.close();
  });
});
