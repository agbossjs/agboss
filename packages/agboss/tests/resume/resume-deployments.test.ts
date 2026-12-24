import { beforeEach, describe, expect, it } from "vitest";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { ExecutionStatus } from "../../src/app/types.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { replyWith } from "../../src/testing/index.js";
import { builtApplicationOf } from "../../src/application/create-app.js";
import { TEST_IDEMPOTENCY_KEYS } from "../../src/application/idempotency-key.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { TEST_PSEUDONYM_KEY } from "../../src/pii/application-key.js";
import { ScriptBook } from "../../src/testing/script-book.js";
import { createScriptedGateway } from "../../src/testing/scripted-gateway.js";
import { answerOf, execute } from "../helpers/flow.js";
import type { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { resetSharedDatabase } from "../helpers/shared-infrastructure.js";
import { buildOffer, type OfferOptions } from "./offer-builds.js";

/**
 * #1465 at run time (ADR-0043): builds of one offer application over one durable database. A paused execution is
 * answered by a build whose snapshot is the same or provably compatible; an older build never takes what a newer one
 * touched; an execution no live build can continue is held, and a rollback lifts it.
 */

const APPROVED = { approved: true, note: "ok" };
/** What every deployment of a test shares: the database, the way a real durable store is shared. */
let database = new InMemoryDatabase();
let pods = 0;
/** The records of the last deployment: the same database whichever deployment's. */
let records: ExecutionRecordRepository;

/** One deployment: the build's app instance over the shared database, its model scripted. */
async function deploy(options: OfferOptions = {}) {
  const offer = buildOffer({ ...options, durable: true });
  const book = new ScriptBook();
  book
    .scriptOf("agent:drafter-agent")
    .thenReturn(
      replyWith(offer.Draft, { text: "a draft" }),
      replyWith(offer.Draft, { text: "a draft" }),
    );
  pods += 1;
  const built = await builtApplicationOf(
    offer.app,
    { processEnv: {}, gateway: createScriptedGateway(book) },
    {
      registersBuild: true,
      database,
      quiet: true,
      instanceId: `pod-${String(pods)}`,
      idempotencyTestKeys: TEST_IDEMPOTENCY_KEYS,
      piiTestKey: TEST_PSEUDONYM_KEY,
    },
  );
  records = built.infrastructure.records;
  return { app: built.app, start: offer.Start };
}

/** An execution paused at the approval under the build `options`, the build's instance closed. */
async function pausedUnder(options: OfferOptions = {}) {
  const { app, start } = await deploy(options);
  const paused = await execute(app, start, { item: "a coat" });
  await app.close();
  return paused;
}

/** Waits for the background looks of a just-started instance: store calls only, no timer. */
async function looked(): Promise<void> {
  for (let turn = 0; turn < 200; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

beforeEach(() => {
  database = new InMemoryDatabase();
  resetSharedDatabase();
});

describe("#1465 AC1: a prompt edit strands nobody", () => {
  it("the execution paused under the first build is answered by the edited one, with no policy, and names the new build", async () => {
    const paused = await pausedUnder();
    const first = await records.builds.executionBuild("default", paused.executionId);
    const { app } = await deploy({ prompt: "Draft the offer, politely." });

    const done = await app.resume(answerOf(paused, APPROVED));
    await app.close();

    expect(paused.status).toBe(ExecutionStatus.Paused);
    expect(done.status).toBe(ExecutionStatus.Finished);
    const now = await records.builds.executionBuild("default", paused.executionId);
    expect(now?.started).toEqual(first?.started);
    expect(now?.latest.buildSequence).toBe(2);
    expect(now?.latest.snapshotHash).toBe(first?.latest.snapshotHash);
    expect(now?.latest.buildId).not.toBe(first?.latest.buildId);
  });

  it("an agent added on another route changes the snapshot and strands nobody: the pause elsewhere is answered", async () => {
    const paused = await pausedUnder();
    const { app } = await deploy({ extraRoute: true });

    const done = await app.resume(answerOf(paused, APPROVED));
    await app.close();

    expect(done.status).toBe(ExecutionStatus.Finished);
    expect(
      (await records.builds.executionBuild("default", paused.executionId))?.latest.buildSequence,
    ).toBe(2);
  });
});

describe("#1465 AC2: an answer contract that changed incompatibly is refused, the pause stays pending", () => {
  it("while an instance of the old build lives the answer is refused naming the node and the field, and that instance answers it", async () => {
    const { app: first, start } = await deploy();
    const paused = await execute(first, start, { item: "a coat" });
    const { app: next } = await deploy({ reasonRequired: true });

    const refused = next.resume(answerOf(paused, { ...APPROVED, reason: 3 }));

    await expect(refused).rejects.toBeInstanceOf(ExecutionError.IncompatibleResume);
    await expect(refused).rejects.toThrow(
      /\[resume\.incompatible-answer\].*approve-offer-external-task.*reason/,
    );
    await looked();
    expect((await next.listHeld()).items).toEqual([]);
    await next.close();
    const done = await first.resume(answerOf(paused, APPROVED));
    await first.close();
    expect(done.status).toBe(ExecutionStatus.Finished);
  });
});

describe("#1465 decision 140: app.resume never holds; the build look is the only writer of NoCompatibleBuild", () => {
  it("while the execution is not held a refused resume is IncompatibleResume however often it is asked: nothing is held, the pause stays pending", async () => {
    const { app: first, start } = await deploy();
    const paused = await execute(first, start, { item: "a coat" });
    const { app: next } = await deploy({ reasonRequired: true });
    const wrong = answerOf(paused, { ...APPROVED, reason: 3 });

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const refused = next.resume(wrong);
      await expect(refused).rejects.toBeInstanceOf(ExecutionError.IncompatibleResume);
      await expect(refused).rejects.not.toBeInstanceOf(ExecutionError.Held);
      expect((await next.listHeld()).items).toEqual([]);
    }

    await looked();
    expect((await next.listHeld()).items).toEqual([]);
    await next.close();
    // the pause was never touched: the build that can answer it does
    expect((await first.resume(answerOf(paused, APPROVED))).status).toBe(ExecutionStatus.Finished);
    await first.close();
  });

  it("once the look held it, resume is ExecutionError.Held and not IncompatibleResume: the hold is the look's, with the look's reason", async () => {
    const paused = await pausedUnder();
    const { app: next } = await deploy({ reasonRequired: true });
    await looked();
    const wrong = answerOf(paused, { ...APPROVED, reason: 3 });

    const refused = next.resume(wrong);

    await expect(refused).rejects.toBeInstanceOf(ExecutionError.Held);
    await expect(refused).rejects.not.toBeInstanceOf(ExecutionError.IncompatibleResume);
    expect((await next.listHeld()).items.map((one) => [one.executionId, one.reason])).toEqual([
      [paused.executionId, HoldReason.NoCompatibleBuild],
    ]);
    await next.close();
  });
});

describe("#1465 AC5: an older build never takes what a newer one touched", () => {
  it("a compatible but lower-ranked instance refuses an execution the newer build started, and answers its own", async () => {
    const old = await pausedUnder();
    const { app: second, start } = await deploy({ prompt: "Draft the offer, politely." });
    const touched = await execute(second, start, { item: "a hat" });
    const { app: first } = await deploy();

    const refused = first.resume(answerOf(touched, APPROVED));

    await expect(refused).rejects.toBeInstanceOf(ExecutionError.IncompatibleResume);
    await expect(refused).rejects.toThrow(/\[resume\.older-build\]/);
    expect((await first.resume(answerOf(old, APPROVED))).status).toBe(ExecutionStatus.Finished);
    expect((await second.resume(answerOf(touched, APPROVED))).status).toBe(
      ExecutionStatus.Finished,
    );
    await first.close();
    await second.close();
  });

  it("a rollback: the first build alone alive holds what a higher rank took; activate and one lift give it back", async () => {
    // the first build registers (rank 1) and stops; the edited one ranks 2 and starts an execution
    await (await deploy()).app.close();
    const { app: second, start } = await deploy({ prompt: "Draft the offer, politely." });
    const touched = await execute(second, start, { item: "a hat" });
    await second.close();
    const { app: first } = await deploy();
    await looked();
    await expect(first.resume(answerOf(touched, APPROVED))).rejects.toBeInstanceOf(
      ExecutionError.Held,
    );
    // the hold stands until a build of the rank that took it lifts it: the first build's rank is 1, the execution's 2
    const refused = await first.liftHold({ executionId: touched.executionId });
    expect(refused.items.map((one) => [one.outcome, one.code])).toEqual([
      ["failed", "hold.lift-refused"],
    ]);
    const [live] = await records.builds.liveBuilds("offer-application", 0);

    await records.builds.activateBuild("offer-application", live?.buildId ?? "");
    const lifted = await first.liftHold({ executionId: touched.executionId });
    const done = await first.resume(answerOf(touched, APPROVED));
    await first.close();

    expect(lifted.items.map((one) => one.outcome)).toEqual(["lifted"]);
    expect(done.status).toBe(ExecutionStatus.Finished);
  });
});

describe("#1465 AC9, AC10: an execution no live build can continue is held, and a rollback lifts it", () => {
  it("while an instance of the old build is alive nothing is held for incompatibility", async () => {
    const { app: first, start } = await deploy();
    const paused = await execute(first, start, { item: "a coat" });
    const { app: next } = await deploy({ reasonRequired: true });
    await looked();

    expect((await next.listHeld()).items).toEqual([]);
    await next.close();
    expect((await first.resume(answerOf(paused, APPROVED))).status).toBe(ExecutionStatus.Finished);
    await first.close();
  });

  it("once no live build can continue it, it is held with the build's reason; a rollback and one lift continue it", async () => {
    const paused = await pausedUnder();
    const { app: next } = await deploy({ reasonRequired: true });
    await looked();

    const held = await next.listHeld();
    expect(held.items.map((one) => [one.executionId, one.reason])).toEqual([
      [paused.executionId, HoldReason.NoCompatibleBuild],
    ]);
    await expect(next.resume(answerOf(paused, { ...APPROVED, reason: 3 }))).rejects.toBeInstanceOf(
      ExecutionError.Held,
    );
    await next.close();

    const { app: back } = await deploy();
    const lifted = await back.liftHold({ executionId: paused.executionId });
    const done = await back.resume(answerOf(paused, APPROVED));
    await back.close();

    expect(lifted.items.map((one) => one.outcome)).toEqual(["lifted"]);
    expect(done.status).toBe(ExecutionStatus.Finished);
  });

  it("a renamed node is held: the check names it before the deployment, the deployment leaves the execution held", async () => {
    const paused = await pausedUnder();
    const { app: next } = await deploy({ taskName: "sign-off-offer-external-task" });
    await looked();

    expect((await next.listHeld()).items.map((one) => one.executionId)).toEqual([
      paused.executionId,
    ]);
    await next.close();
  });
});
