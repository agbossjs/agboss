import { beforeEach, describe, expect, it } from "vitest";
import { ExecutionStatus } from "../../src/app/types.js";
import { builtApplicationOf } from "../../src/application/create-app.js";
import { TEST_IDEMPOTENCY_KEYS } from "../../src/application/idempotency-key.js";
import { buildCallsOf, BuildStoreUnavailable } from "../../src/application/build-calls.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import type { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { TEST_PSEUDONYM_KEY } from "../../src/pii/application-key.js";
import { readResumeSnapshots } from "../../src/resume/resume-read.js";
import { replyWith } from "../../src/testing/index.js";
import { ScriptBook } from "../../src/testing/script-book.js";
import { createScriptedGateway } from "../../src/testing/scripted-gateway.js";
import { answerOf, execute } from "../helpers/flow.js";
import { resetSharedDatabase } from "../helpers/shared-infrastructure.js";
import { buildOffer, type OfferOptions } from "./offer-builds.js";

/**
 * #1465 AC7, AC9: `app.exportLiveSnapshots()` and `app.activateBuild()` — what `agboss snapshots export | activate`
 * call. Builds of one offer application over one durable database: the export names every snapshot the store holds
 * with its builds and the pauses resting at each point; the activation is the rollback that gives a build the top rank.
 */

const APP = "offer-application";
const APPROVED = { approved: true, note: "ok" };
let database = new InMemoryDatabase();
let pods = 0;
let records: ExecutionRecordRepository;

async function deploy(options: OfferOptions = {}, registersBuild = true) {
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
      database,
      registersBuild,
      quiet: true,
      instanceId: `pod-${String(pods)}`,
      idempotencyTestKeys: TEST_IDEMPOTENCY_KEYS,
      piiTestKey: TEST_PSEUDONYM_KEY,
    },
  );
  records = built.infrastructure.records;
  return { app: built.app, start: offer.Start };
}

beforeEach(() => {
  database = new InMemoryDatabase();
  resetSharedDatabase();
});

describe("app.exportLiveSnapshots", () => {
  it("names each snapshot with its builds by rank, whether one is alive, and the pauses resting at each point", async () => {
    const { app: first, start } = await deploy();
    await execute(first, start, { item: "a coat" });
    await execute(first, start, { item: "a hat" });
    await first.close();
    const { app: next } = await deploy({ reasonRequired: true });

    const exported = await next.exportLiveSnapshots();
    await next.close();

    expect(exported.application).toBe(APP);
    expect(exported.snapshots).toHaveLength(2);
    const withRank = (rank: number) =>
      exported.snapshots.find((one) => one.builds.some((build) => build.buildSequence === rank));
    const old = withRank(1);
    const current = withRank(2);
    expect(old?.builds).toEqual([{ buildId: expect.any(String), buildSequence: 1, isLive: false }]);
    expect(old?.resting).toEqual([
      { workflow: "offer-workflow", node: "approve-offer-external-task", count: 2 },
    ]);
    expect(current?.builds).toEqual([
      { buildId: expect.any(String), buildSequence: 2, isLive: true },
    ]);
    expect(current?.resting).toEqual([]);
    expect(old?.snapshotHash).not.toBe(current?.snapshotHash);
    expect(old?.snapshot).toMatchObject({ application: APP, snapshotFormatVersion: 2 });
  });

  it("is read back by the reader of `agboss check --against`, hash and counts as exported", async () => {
    const { app, start } = await deploy();
    await execute(app, start, { item: "a coat" });

    const exported = await app.exportLiveSnapshots();
    await app.close();
    const read = readResumeSnapshots(JSON.stringify({ result: exported }));

    expect(read.kind).toBe("snapshots");
    if (read.kind !== "snapshots") return;
    expect(read.snapshots.map((one) => [one.snapshotHash, one.resting])).toEqual(
      exported.snapshots.map((one) => [one.snapshotHash, one.resting]),
    );
  });

  it("counts every pause of a resting execution at its own point, and an execution that finished not at all", async () => {
    const { app, start } = await deploy();
    const done = await execute(app, start, { item: "a coat" });
    await app.resume(answerOf(done, APPROVED));
    await execute(app, start, { item: "a hat" });

    const exported = await app.exportLiveSnapshots();
    await app.close();

    expect(exported.snapshots.flatMap((one) => one.resting)).toEqual([
      { workflow: "offer-workflow", node: "approve-offer-external-task", count: 1 },
    ]);
  });
});

describe("an instance that does not register its build (an operator's read)", () => {
  it("reads what the other builds left and saves no snapshot, takes no rank, leaves no liveness row", async () => {
    const { app: first, start } = await deploy();
    await execute(first, start, { item: "a coat" });
    await first.close();
    const [kept] = await records.builds.listSnapshots(APP);

    const { app: operator } = await deploy({ prompt: "Draft the offer, politely." }, false);
    const exported = await operator.exportLiveSnapshots();
    await operator.close();

    expect(exported.snapshots.map((one) => one.snapshotHash)).toEqual([kept?.snapshotHash]);
    expect(exported.snapshots[0]?.resting).toHaveLength(1);
    expect((await records.builds.listBuilds(APP)).map((one) => one.buildSequence)).toEqual([1]);
    expect(await records.builds.liveBuilds(APP, 0)).toEqual([]);
  });
});

describe("app.activateBuild", () => {
  it("a dry run says which rank the build would take and changes nothing", async () => {
    await (await deploy()).app.close();
    const { app } = await deploy({ prompt: "Draft the offer, politely." });
    const [first] = await records.builds.listBuilds(APP);

    const dry = await app.activateBuild({ buildId: first?.buildId ?? "", dryRun: true });

    expect(dry).toEqual({
      buildId: first?.buildId,
      dryRun: true,
      isRegistered: true,
      previousSequence: 1,
      buildSequence: 3,
    });
    expect(await records.builds.buildSequenceOf(APP, first?.buildId ?? "")).toBe(1);
    await app.close();
  });

  it("gives the build the highest rank; again it moves above itself, as the store's activate does", async () => {
    await (await deploy()).app.close();
    const { app } = await deploy({ prompt: "Draft the offer, politely." });
    const [first] = await records.builds.listBuilds(APP);

    const done = await app.activateBuild({ buildId: first?.buildId ?? "" });

    expect(done).toEqual({
      buildId: first?.buildId,
      dryRun: false,
      isRegistered: true,
      previousSequence: 1,
      buildSequence: 3,
    });
    expect((await records.builds.listBuilds(APP)).map((one) => one.buildSequence)).toEqual([2, 3]);
    await app.close();
  });

  it("a build the application never registered is reported and nothing changes", async () => {
    const { app } = await deploy();

    const real = await app.activateBuild({ buildId: "no-such-build" });
    const dry = await app.activateBuild({ buildId: "no-such-build", dryRun: true });
    await app.close();

    expect(real).toEqual({ buildId: "no-such-build", dryRun: false, isRegistered: false });
    expect(dry).toEqual({ buildId: "no-such-build", dryRun: true, isRegistered: false });
    expect((await records.builds.listBuilds(APP)).map((one) => one.buildSequence)).toEqual([1]);
  });

  it("a rollback by the call: the first build alone alive holds what a higher rank took; activating it and one lift give it back", async () => {
    await (await deploy()).app.close();
    const { app: second, start } = await deploy({ prompt: "Draft the offer, politely." });
    const touched = await execute(second, start, { item: "a hat" });
    await second.close();
    const { app: first } = await deploy();
    for (let turn = 0; turn < 200; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    const [one] = await records.builds.listBuilds(APP);

    const activation = await first.activateBuild({ buildId: one?.buildId ?? "" });
    const lifted = await first.liftHold({ executionId: touched.executionId });
    const done = await first.resume(answerOf(touched, APPROVED));
    await first.close();

    expect(activation.buildSequence).toBe(3);
    expect(lifted.items.map((item) => item.outcome)).toEqual(["lifted"]);
    expect(done.status).toBe(ExecutionStatus.Finished);
  });
});

describe("the calls of an instance whose records have no build store", () => {
  it("both are refused with their own code and change nothing", async () => {
    const calls = buildCallsOf({
      build: undefined,
      pauses: { findAllByTenantIdAndRootExecutionId: () => Promise.resolve([]) },
    });

    await expect(calls.exportLiveSnapshots()).rejects.toBeInstanceOf(BuildStoreUnavailable);
    await expect(calls.activateBuild({ buildId: "b" })).rejects.toMatchObject({
      code: "build.store-unavailable",
    });
  });
});
