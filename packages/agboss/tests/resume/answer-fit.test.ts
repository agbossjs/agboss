import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ExecutionRole, ExecutionStatus } from "../../src/index.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { replyWith } from "../../src/testing/index.js";
import { ScriptBook } from "../../src/testing/script-book.js";
import { seconds } from "../../src/units/index.js";
import { answerOf, execute } from "../helpers/flow.js";
import { logged, resetLogged } from "../helpers/log.js";
import { collect, instanceMeter } from "../metrics/support/metric-reader.js";
import { Deployments, settle } from "./deployments.js";
import { buildOffer, type OfferOptions } from "./offer-builds.js";
import { buildContract } from "./parallel-tasks.js";

/**
 * #1614: in a rolling deployment the build that accepted an answer and the one that finds it may ask for different forms. A build takes
 * an answer only when its own form takes all of it; otherwise it takes nothing of the tree, which waits for a build that can.
 */
const deployments = new Deployments();
beforeEach(() => {
  deployments.reset();
  resetLogged();
});
afterEach(() => deployments.close());

async function deploy(options: OfferOptions = {}, role?: ExecutionRole) {
  const offer = buildOffer({ ...options, durable: true });
  const book = new ScriptBook();
  book.scriptOf("agent:drafter-agent").thenReturn(replyWith(offer.Draft, { text: "a draft" }));
  const meter = instanceMeter();
  const started = await deployments.start(offer.app, {
    role,
    book,
    meterProvider: meter.provider,
  });
  const left = async () =>
    (await collect(meter))
      .get("agboss.instance.resume.skipped_answer")
      ?.points.map((point) => point.value);
  return { ...started, start: offer.Start, left };
}

const COAT = { item: "a coat" };
const incompatible = () => logged.filter((entry) => entry.code === "recovery.incompatible");

/** `count` looks of the recovery sweep. */
async function looks(count: number): Promise<void> {
  for (let look = 0; look < count; look += 1) {
    await deployments.clock.advance(seconds(31));
    await settle();
  }
}

/** An execution an older build paused, answered through a front of a newer one that is gone since: only the older one looks. */
async function answeredByNewer(
  forms: { readonly older: OfferOptions; readonly newer: OfferOptions },
  decision: Readonly<Record<string, unknown>>,
) {
  const old = await deploy(forms.older);
  const paused = await execute(old.app, old.start, COAT);
  const front = await deploy(forms.newer, ExecutionRole.Api);
  await front.app.enqueueResume(answerOf(paused, decision));
  await front.app.close();
  await looks(3);
  return { old, paused };
}

const NOTE_OPTIONAL = { older: {}, newer: { note: "optional" } } as const;
const NOTE_NEW = { older: { note: "gone" }, newer: { note: "optional" } } as const;

describe("#1614 an answer of a newer build's form", () => {
  it.each([
    ["lacks a field the older build requires", NOTE_OPTIONAL, { approved: true }],
    ["has a field the older build does not know", NOTE_NEW, { approved: true, note: "only 5" }],
  ])("that %s is left by it, and taken by a worker of the newer build", async (_, forms, given) => {
    const { old, paused } = await answeredByNewer(forms, given);

    expect(await old.status(paused.executionId)).toBe("running");
    expect(await old.latest(paused.executionId)).toBe(1);
    await old.app.close();
    const worker = await deploy(forms.newer);
    await looks(1);
    expect(await worker.status(paused.executionId)).toBe("answered");
    expect(await worker.latest(paused.executionId)).toBe(2);
  });

  it("is told once per pause however often the older build looks, in the log and as a metric, with no value of the answer", async () => {
    const { old, paused } = await answeredByNewer(NOTE_NEW, { approved: true, note: "only 5" });

    expect(await old.left()).toEqual([1]);
    const [entry, ...more] = incompatible();
    expect(more).toEqual([]);
    expect(entry?.message).toContain(paused.executionId);
    expect(entry?.message).toContain("note");
    expect(entry?.message).not.toContain("only 5");
  });

  it("is taken by the older build when its own form takes all of it", async () => {
    const { old, paused } = await answeredByNewer(NOTE_OPTIONAL, { approved: true, note: "fine" });

    expect(await old.status(paused.executionId)).toBe("answered");
    expect(await old.left()).toBeUndefined();
  });

  it("leaves a tree app.cancel still ends when no build that can take it comes", async () => {
    const { old, paused } = await answeredByNewer(NOTE_OPTIONAL, { approved: true });

    await old.app.cancel(paused.threadId);
    await settle();

    expect(await old.status(paused.executionId)).toBe("cancelled");
  });
});

describe("#1614 a person who answers beside an answer this build cannot take", () => {
  it("is not refused: both answers wait, and a worker of the newer build takes them", async () => {
    const first = buildContract();
    const old = await deployments.start(first.app);
    const paused = await execute(old.app, first.Start, { title: "supply" });
    const noted = buildContract({ isNoted: true }).app;
    const front = await deployments.start(noted, { role: ExecutionRole.Api });
    await front.app.enqueueResume(answerOf(paused, { signed: true, note: "page 3 only" }, 1));
    await front.app.close();

    await old.app.resume(answerOf(paused, { signed: true }, 0));

    expect(await old.status(paused.executionId)).toBe("running");
    await old.app.close();
    const worker = await deployments.start(noted);
    await looks(1);
    expect(await worker.status(paused.executionId)).toBe("paused");
    expect(await worker.latest(paused.executionId)).toBe(2);
  });
});

describe("#1614 an answer to a task this build does not have", () => {
  it("is refused as an execution of another build, not as an unknown task", async () => {
    const old = await deploy();
    const paused = await execute(old.app, old.start, COAT);
    const next = await deploy({ taskName: "sign-offer-external-task" }, ExecutionRole.Api);

    await expect(next.app.resume(answerOf(paused, { approved: true }))).rejects.toBeInstanceOf(
      ExecutionError.IncompatibleResume,
    );

    const done = await old.app.resume(answerOf(paused, { approved: true, note: "fine" }));
    expect(done.status).toBe(ExecutionStatus.Finished);
  });
});
