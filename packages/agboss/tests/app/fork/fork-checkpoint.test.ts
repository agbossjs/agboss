/**
 * #1621 AC1 — a fork of an execution that rests at a person's approval, read from its checkpoint: the exact state before
 * the step, nothing of the source moved (every row of the store compared), surrogates for its personal data unless
 * the real values are asked for, and the fork its owner's own.
 */
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, vi } from "vitest";
import { ForkError } from "../../../src/core/error-families/fork-errors.js";
import { HoldReason } from "../../../src/infrastructure/execution-hold.js";
import { FileDto } from "../../../src/dto/index.js";
import {
  ExecutionLeaseRepository,
  ExecutionRecordRepository,
  ExecutionStatus,
} from "../../../src/index.js";
import { ExecutionRecordStatus } from "../../../src/infrastructure/execution-record-status.js";
import { replyWith, testWith } from "../../../src/testing/index.js";
import { execute } from "../../helpers/flow.js";
import { sqliteFilePerTest } from "../../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  AnswerOrderAgent,
  CARD_HOLDER,
  did,
  EMAIL,
  ForkAnswerDto,
  ForkOrderApplication,
  ForkOrderStart,
  ForkOrderUnkeptApplication,
  ForkTwiceStart,
  ORDER,
  PLAIN_ORDER,
  pauseIds,
  resetDid,
  rowsOf,
  spendOf,
  storeOf,
} from "./fork-order.fixture.js";

const file = sqliteFilePerTest();
const test = testWith(ForkOrderApplication, { storage: "listed" });
const unkept = testWith(ForkOrderUnkeptApplication, { storage: "listed" });
const APPROVED = {
  pausePolicy: { answers: { "approve-order-external-task": { approved: true } } },
} as const;
const FROM = { fromStep: "approve-order-external-task", dryRun: APPROVED } as const;

beforeEach(resetDid);

describe("#1621 AC1: a fork of a paused execution", () => {
  test("runs from the approval on the checkpoint's state; no row of any table changes but the money's", async ({
    app,
    mockModel,
  }) => {
    const agent = mockModel(AnswerOrderAgent).thenReturn(replyWith(ForkAnswerDto, { text: "ok" }));
    const paused = await execute(app, ForkOrderStart, ORDER, { ownerId: "ann" });
    expect(paused.status).toBe(ExecutionStatus.Paused);
    const before = storeOf(file.path);

    const forked = await app.fork({
      ...FROM,
      executionId: paused.executionId,
      ownerId: "ann",
    });

    expect(forked.status).toBe(ExecutionStatus.Finished);
    expect(forked.output).toEqual({ text: "ok" });
    expect(forked.fork).toMatchObject({
      sourceKind: "live-checkpoint",
      sourceStatus: "paused",
      isSurrogated: true,
      hasRedactedFields: false,
      skippedUpstreamSteps: 2,
      rehydratedSlots: ["ForkOrderDto", "ForkChargeDto"],
    });
    expect(forked.executionId).not.toBe(paused.executionId);
    expect(forked.threadId).not.toBe(paused.threadId);
    expect(did).toMatchObject({ charges: 1, labels: 1, asks: 1 });
    expect(agent.requests).toHaveLength(1);
    const after = storeOf(file.path);
    expect(rowsOf(after)).toEqual(rowsOf(before));
    expect(spendOf(before, paused.executionId)).not.toEqual([]);
    expect(spendOf(after, paused.executionId)).toEqual(spendOf(before, paused.executionId));
  });

  test("still waits for its own answer afterwards, and finishes on it", async ({
    app,
    mockModel,
  }) => {
    mockModel(AnswerOrderAgent).thenReturn(
      replyWith(ForkAnswerDto, { text: "forked" }),
      replyWith(ForkAnswerDto, { text: "source" }),
    );
    const paused = await execute(app, ForkOrderStart, ORDER);
    await app.fork({ ...FROM, executionId: paused.executionId });

    const finished = await app.resume(
      { pauseId: pauseIds[0] ?? "", decision: { approved: true } },
      { actor: { id: "manager" } },
    );

    expect(finished.output).toEqual({ text: "source" });
    expect(did.charges).toBe(1);
  });

  test("gives its models surrogates of the personal data, and none of it appears in the result", async ({
    app,
    mockModel,
  }) => {
    const agent = mockModel(AnswerOrderAgent).thenReturn(replyWith(ForkAnswerDto, { text: "ok" }));
    const paused = await execute(app, ForkOrderStart, ORDER);

    const forked = await app.fork({
      ...FROM,
      executionId: paused.executionId,
      includeRecord: true,
    });

    const asked = JSON.stringify(agent.requests);
    for (const raw of [EMAIL, CARD_HOLDER]) {
      expect(asked).not.toContain(raw);
      expect(JSON.stringify(forked)).not.toContain(raw);
    }
  });

  test("with surrogatePii: false runs on the real values", async ({ app, mockModel }) => {
    mockModel(AnswerOrderAgent).thenReturn(replyWith(ForkAnswerDto, { text: "ok" }));
    const paused = await execute(app, ForkOrderStart, ORDER);
    const before = storeOf(file.path);

    const forked = await app.fork({
      ...FROM,
      executionId: paused.executionId,
      surrogatePii: false,
      includeRecord: true,
    });

    expect(forked.fork).toMatchObject({ sourceKind: "live-checkpoint", isSurrogated: false });
    const order = forked.record?.scope.find((one) => one.slot === "ForkOrderDto");
    expect(order?.value).toMatchObject({ orderId: "7" });
    expect(rowsOf(storeOf(file.path))).toEqual(rowsOf(before));
  });

  test("a held one is forked like a paused one, and stays held", async ({ app, mockModel }) => {
    mockModel(AnswerOrderAgent).thenReturn(replyWith(ForkAnswerDto, { text: "ok" }));
    const paused = await execute(app, ForkOrderStart, ORDER);
    const tree = { tenantId: "default", rootExecutionId: paused.executionId };
    const leases = app.resolve(ExecutionLeaseRepository);
    await leases.raiseFrameworkHold(tree, { reason: HoldReason.RequiredInputMissing });
    const marks = await leases.pauseOf(tree);

    const forked = await app.fork({ ...FROM, executionId: paused.executionId });

    expect(forked.status).toBe(ExecutionStatus.Finished);
    expect(await leases.pauseOf(tree)).toEqual(marks);
  });

  test("of another tenant does not exist for the caller", async ({ app }) => {
    const paused = await execute(app, ForkOrderStart, ORDER);

    await expect(
      app.fork({ ...FROM, executionId: paused.executionId, tenantId: "other" }),
    ).rejects.toBeInstanceOf(ForkError.SourceNotFound);
  });

  unkept("needs no kept history", async ({ app, mockModel }) => {
    mockModel(AnswerOrderAgent).thenReturn(replyWith(ForkAnswerDto, { text: "ok" }));
    const paused = await execute(app, ForkOrderStart, ORDER);

    const forked = await app.fork({ ...FROM, executionId: paused.executionId });

    expect(forked.fork.sourceKind).toBe("live-checkpoint");
    expect(forked.output).toEqual({ text: "ok" });
  });
});

describe("#1621: a live fork of a paused execution", () => {
  const LIVE = {
    fromStep: "approve-order-external-task",
    dryRun: false,
    acknowledgeNonIdempotentEffects: ["answer-order-agent.fork-note-tool"],
  } as const;

  test("needs its real values: under surrogates it is refused, naming the masked fields", async ({
    app,
  }) => {
    const { executionId } = await execute(app, ForkOrderStart, ORDER);
    const before = storeOf(file.path);

    const refused: unknown = await app
      .fork({ ...LIVE, executionId })
      .catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(ForkError.SurrogateLiveRefused);
    expect(refused).toMatchObject({
      fields: expect.arrayContaining(["scope.ForkOrderDto.holder"]) as string[],
    });
    expect(JSON.stringify(refused)).not.toContain(EMAIL);
    expect(storeOf(file.path)).toEqual(before);
  });

  test("runs on them when they are asked for, and hides them from what it says", async ({
    app,
    mockModel,
  }) => {
    const agent = mockModel(AnswerOrderAgent).thenReturn(replyWith(ForkAnswerDto, { text: "ok" }));
    const { executionId } = await execute(app, ForkOrderStart, ORDER);

    const forked = await app.fork({ ...LIVE, executionId, surrogatePii: false });
    expect(forked.status).toBe(ExecutionStatus.Paused);
    expect(forked.fork).toMatchObject({ isSurrogated: false, maskedFields: [], isVouched: true });
    expect(JSON.stringify(forked.fork)).not.toContain(CARD_HOLDER);
    expect(agent.requests).toEqual([]);
    const finished = await app.resume(
      { pauseId: pauseIds.at(-1) ?? "", decision: { approved: true } },
      { actor: { id: "manager" } },
    );
    expect(finished.output).toEqual({ text: "ok" });
    expect(did.charges).toBe(1);
  });

  unkept(
    "without a kept history runs when its turn names this very configuration, else is refused",
    async ({ app }) => {
      const { executionId } = await execute(app, ForkOrderStart, ORDER);
      const request = { ...LIVE, executionId, surrogatePii: false } as const;

      expect((await app.fork(request)).status).toBe(ExecutionStatus.Paused);

      const turns = app.resolve(ExecutionRecordRepository);
      const find = turns.findByTenantIdAndRunId.bind(turns);
      vi.spyOn(turns, "findByTenantIdAndRunId").mockImplementation(async (tenantId, runId) => {
        const turn = await find(tenantId, runId);
        return turn && { ...turn, configHash: "another" };
      });
      await expect(app.fork(request)).rejects.toBeInstanceOf(ForkError.GraphChanged);
    },
  );

  for (const [kept, on] of [
    ["with", test],
    ["without", unkept],
  ] as const)
    on(
      `past an approval in a child is refused on the real values too, ${kept} a kept history`,
      async ({ app }) => {
        const { executionId } = await execute(app, ForkTwiceStart, PLAIN_ORDER);
        await app.resume(
          { pauseId: pauseIds.at(-1) ?? "", decision: { approved: true } },
          { actor: { id: "manager" } },
        );
        expect(pauseIds).toHaveLength(2);
        const before = storeOf(file.path);

        for (const surrogatePii of [false, true])
          await expect(
            app.fork({
              executionId,
              fromStep: "confirm-order-external-task",
              dryRun: false,
              surrogatePii,
            }),
          ).rejects.toMatchObject({
            code: "fork.live-after-approval",
            approvals: ["ask-order-workflow:1"],
          });
        expect(storeOf(file.path)).toEqual(before);
      },
    );

  for (const [kept, on] of [
    ["with", test],
    ["without", unkept],
  ] as const)
    on(
      `is told the calls of its source on the real values too, ${kept} a kept history`,
      async ({ app }) => {
        const { executionId } = await execute(app, ForkOrderStart, PLAIN_ORDER);

        const forked = await app.fork({
          executionId,
          fromStep: "charge-order-action",
          dryRun: false,
          surrogatePii: false,
          acknowledgeNonIdempotentEffects: [
            "charge-order-action",
            "answer-order-agent.fork-note-tool",
          ],
        });

        expect(
          forked.fork.sourceEffects.map(({ component, onLiveFork }) => [component, onLiveFork]),
        ).toEqual([
          ["charge-order-action", "may-repeat"],
          ["payments.charge", "replayed-under-same-key"],
          ["printer.print", "may-repeat"],
        ]);
      },
    );

  test("whose caller has a sensitive value is forked for that caller alone, on its real values", async ({
    app,
  }) => {
    const ann = { execution: { user_id: "ann" } };
    const { executionId } = await execute(app, ForkOrderStart, PLAIN_ORDER, ann);
    const changed = { code: "fork.caller-changed", fields: ["execution.user_id"] };

    await expect(app.fork({ ...LIVE, ...ann, executionId })).rejects.toMatchObject(changed);
    for (const other of [{}, { execution: { user_id: "bob" } }])
      await expect(
        app.fork({ ...LIVE, ...other, executionId, surrogatePii: false }),
      ).rejects.toMatchObject(changed);
    const forked = await app.fork({ ...LIVE, ...ann, executionId, surrogatePii: false });
    expect(forked.status).toBe(ExecutionStatus.Paused);
  });

  test("that went on meanwhile is refused as running, live or dry, though its kept record says paused", async ({
    app,
  }) => {
    const { executionId } = await execute(app, ForkOrderStart, PLAIN_ORDER);
    const turns = app.resolve(ExecutionRecordRepository);
    const find = turns.findByTenantIdAndRunId.bind(turns);
    vi.spyOn(turns, "findByTenantIdAndRunId").mockImplementation(async (tenantId, runId) => {
      const turn = await find(tenantId, runId);
      return turn && { ...turn, status: ExecutionRecordStatus.Running };
    });

    for (const request of [
      { ...LIVE, executionId, surrogatePii: false },
      { ...LIVE, executionId },
      { ...FROM, executionId },
    ])
      await expect(app.fork(request)).rejects.toBeInstanceOf(ForkError.RunningHeader);
  });

  test("whose thread has an earlier turn with a masked value is refused: the agents would read it", async ({
    app,
    mockModel,
  }) => {
    mockModel(AnswerOrderAgent).thenReturn(replyWith(ForkAnswerDto, { text: "ok" }));
    const first = await execute(app, ForkOrderStart, ORDER);
    await app.resume(
      { pauseId: pauseIds.at(-1) ?? "", decision: { approved: true } },
      { actor: { id: "manager" } },
    );
    const { threadId } = first;
    const plain = { orderId: "8", note: "ring twice" };
    const { executionId } = await execute(app, ForkOrderStart, plain, { threadId });

    await expect(app.fork({ ...LIVE, executionId })).rejects.toMatchObject({
      kind: "surrogate-live-refused",
      fields: expect.arrayContaining([
        expect.stringMatching(`^thread.${first.executionId}.input`),
      ]) as string[],
    });
    const confirmed = await app.fork({
      ...LIVE,
      executionId,
      allowSurrogateLiveEffects: true,
    });
    expect(confirmed.fork.hasThreadMemory).toBe(true);
    const raw = await app.fork({ ...LIVE, executionId, surrogatePii: false });
    expect(raw.fork.hasThreadMemory).toBe(true);
  });
});

describe("#1621 AC1: a file of the source", () => {
  const PHOTO = Buffer.from("iVBORw0KGgo=", "base64");
  const withPhoto = { ...ORDER, photo: FileDto.fromBytes(PHOTO, { mediaType: "image/png" }) };

  test("is a stub of its media type under surrogates, its own bytes on the real values", async ({
    app,
    mockModel,
  }) => {
    const agent = mockModel(AnswerOrderAgent).thenReturn(
      replyWith(ForkAnswerDto, { text: "stub" }),
      replyWith(ForkAnswerDto, { text: "real" }),
    );
    const paused = await execute(app, ForkOrderStart, withPhoto);
    const { executionId } = paused;

    await app.fork({ ...FROM, executionId });
    await app.fork({ ...FROM, executionId, surrogatePii: false });

    const sha256 = createHash("sha256").update(PHOTO).digest("hex");
    const [stub, real] = agent.requests.map((one) => (one.kind === "chat" ? one.parts : []));
    expect(stub).toEqual([expect.objectContaining({ mediaType: "image/png" })]);
    expect(JSON.stringify(stub)).not.toContain(sha256);
    expect(real).toEqual([expect.objectContaining({ mediaType: "image/png", sha256 })]);
  });
});
