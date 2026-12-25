import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ExecutionRole, ExecutionStatus } from "../../src/index.js";
import { PauseError } from "../../src/core/error-families/pause-errors.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { replyWith } from "../../src/testing/index.js";
import { ScriptBook } from "../../src/testing/script-book.js";
import { seconds } from "../../src/units/index.js";
import { answerOf, execute } from "../helpers/flow.js";
import { Deployments, settle } from "./deployments.js";
import { buildContract } from "./parallel-tasks.js";
import { buildOffer, type OfferOptions } from "./offer-builds.js";

/**
 * #1614 over real builds on one store: an answer never moves an execution to the build that recorded it. That build is written on the
 * execution only when it takes the tree's lease, and an unpause is asked the same question as a recovery.
 */
const deployments = new Deployments();
beforeEach(() => {
  deployments.reset();
});
afterEach(() => deployments.close());

async function deploy(options: OfferOptions = {}, role?: ExecutionRole) {
  const offer = buildOffer({ ...options, durable: true });
  const book = new ScriptBook();
  book.scriptOf("agent:drafter-agent").thenReturn(replyWith(offer.Draft, { text: "a draft" }));
  return { ...(await deployments.start(offer.app, { role, book })), start: offer.Start };
}

const APPROVED = { approved: true, note: "fine" };
const SIGNED = { signed: true };
const COAT = { item: "a coat" };

describe("#1614 an answer recorded by a newer build", () => {
  it("of a person who may not answer changes nothing: the older build still answers its own execution", async () => {
    const old = await deploy();
    const paused = await execute(old.app, old.start, COAT);
    const next = await deploy({ permits: false }, ExecutionRole.Api);

    await expect(next.app.resume(answerOf(paused, APPROVED))).rejects.toBeInstanceOf(
      PauseError.PermissionDenied,
    );

    expect(await next.latest(paused.executionId)).toBe(1);
    const done = await old.app.resume(answerOf(paused, APPROVED));
    expect(done.status).toBe(ExecutionStatus.Finished);
  });

  it("leaves the execution to the build that held it last until a worker takes the lease: then it is that worker's", async () => {
    const old = await deploy();
    const paused = await execute(old.app, old.start, COAT);
    await old.app.close();
    const front = await deploy({ prompt: "Draft it, politely." }, ExecutionRole.Api);

    await front.app.enqueueResume(answerOf(paused, APPROVED));
    await settle();

    expect(await front.latest(paused.executionId)).toBe(1);
    const worker = await deploy({ prompt: "Draft it, politely." });
    await deployments.clock.advance(seconds(31));
    await settle();
    expect(await worker.status(paused.executionId)).toBe("answered");
    expect(await worker.latest(paused.executionId)).toBe(2);
  });
});

describe("#1614 two pauses open at once, answered by two builds", () => {
  it("rest at a third one the newer build cannot continue: it is refused there, and the older one goes on", async () => {
    const first = buildContract();
    const old = await deployments.start(first.app);
    const paused = await execute(old.app, first.Start, { title: "supply" });
    const next = await deployments.start(buildContract({ isShort: true }).app, {
      role: ExecutionRole.Api,
    });

    await next.app.enqueueResume(answerOf(paused, SIGNED, 1));
    await settle();
    const third = await old.app.resume(answerOf(paused, SIGNED, 0));

    expect(third.pending.map((pause) => pause.step)).toEqual(["countersign-external-task"]);
    expect(await next.latest(paused.executionId)).toBe(1);
    await expect(next.app.resume(answerOf(third, SIGNED))).rejects.toBeInstanceOf(
      ExecutionError.IncompatibleResume,
    );
    const done = await old.app.resume(answerOf(third, SIGNED));
    expect(done.status).toBe(ExecutionStatus.Finished);
  });
});

describe("#1614 app.unpause", () => {
  it("by a build that cannot continue the execution is refused, which stays paused and with its build; the older one lifts it", async () => {
    const old = await deploy();
    const paused = await execute(old.app, old.start, COAT);
    await old.app.pause(paused.threadId);
    const next = await deploy({ taskName: "sign-offer-external-task" }, ExecutionRole.Api);

    await expect(next.app.unpause(paused.threadId)).rejects.toBeInstanceOf(
      ExecutionError.IncompatibleResume,
    );

    expect(await next.latest(paused.executionId)).toBe(1);
    await expect(old.app.resume(answerOf(paused, APPROVED))).rejects.toBeInstanceOf(
      ExecutionError.ExternallyPaused,
    );
    expect((await old.app.unpause(paused.threadId)).status).toBe(ExecutionStatus.Paused);
    const done = await old.app.resume(answerOf(paused, APPROVED));
    expect(done.status).toBe(ExecutionStatus.Finished);
  });
});
