/**
 * A person answers the ask for a missing input in the thread of its card, so with a free text: the plain value when one
 * plain value is missing, the JSON object of the missing fields else, and what the policy's interpreter reads out of
 * anything else. A text nobody can read is `PauseError.UninterpretableReply` that says what to write; the pause waits on.
 */
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { channelRefusalOf } from "../../src/channel-transport.js";
import { ChannelOutcome } from "../../src/channels/channel-outcome.js";
import { Nested } from "../../src/dto/index.js";
import { PauseError } from "../../src/core/error-families/pause-errors.js";
import { ExecutionStatus, PauseStatus } from "../../src/index.js";
import { PausedExecutionRepository } from "../../src/infrastructure/paused-execution.repository.js";
import { applicationOf } from "../../src/application/assemble.js";
import { describedDataOf } from "../../src/describe/describe-data.js";
import { holdAskLine } from "../../src/describe/hold-ask.js";
import { replyWith, testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { minutes, seconds } from "../../src/units/index.js";
import { until } from "../channels/fixtures/pause-scripts.js";
import { span } from "../flow/fixtures/pause-extension.fixture.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { askedAtPayer } from "./fixtures/asked-at-payer.js";
import {
  AskE2eApplication,
  AskNoteDto,
  AskOrderDto,
  asked,
  resetAsked,
} from "./fixtures/missing-input-ask.fixture.js";
import {
  AskCodeApplication,
  AskCodeInterpreter,
  AskModelApplication,
  AskModelInterpreter,
  AskPlainApplication,
  interpreted,
} from "./fixtures/missing-input-interpreters.fixture.js";

const file = sqliteFilePerTest();
beforeEach(() => {
  resetAsked();
  interpreted.length = 0;
});

/** The ask's answer as this ask's fields make it: its answer tool is named after the target's output. */
class HoldMissingInputSuppliedDto {
  @Nested(AskOrderDto)
  order!: AskOrderDto;

  @Nested(AskNoteDto)
  note!: AskNoteDto;
}

const DESK = { actor: { id: "desk" } };
const ORDER = { orderId: "o-1", amount: 7 };
const NOTE = { note: "asked of the desk" };
const BOTH =
  'a JSON object: {"order": {"orderId": <text>, "amount": <whole number>}, "note": {"note": <text>}}';

/** The payer's ask on a restarted instance that lacks `slots`: how to answer it and what became of it. */
async function askOf(app: TestApp, recoverApp: () => Promise<TestApp>, slots?: readonly string[]) {
  const { restarted } = await askedAtPayer(file.path, app, recoverApp, slots);
  const pauseId = asked.sent[0]?.pauseId ?? "";
  const status = async () =>
    (
      await restarted
        .resolve(PausedExecutionRepository)
        .findByTenantIdAndPauseId("default", pauseId)
    )?.status;
  const reply = (text: string) => restarted.resume({ pauseId, reply: text }, DESK);
  const refusal = (text: string) =>
    reply(text).then(
      () => undefined,
      (error: unknown) => error,
    );
  return { restarted, pauseId, status, reply, refusal };
}

describe("a reply to the ask, with no interpreter", () => {
  const test = testWith(AskE2eApplication, { storage: "listed" });

  test("one text is missing: the reply says it is the value, as the card shows; anything else a person writes is none", async ({
    app,
    recoverApp,
  }) => {
    const ask = await askOf(app, recoverApp, ["AskNoteDto"]);
    expect(asked.sent[0]?.input).toMatchObject({
      fields: ["note"],
      expected: [{ field: "note", description: "note: a note to the payer" }],
      expectedReply: "a line: note: <text>",
    });

    for (const said of ["wait, do NOT pay yet - which order is this?", "yes", "0"]) {
      const refused = await ask.refusal(said);
      expect(refused).toBeInstanceOf(PauseError.UninterpretableReply);
      expect(refused).toMatchObject({ expected: "a line: note: <text>" });
    }
    expect(await ask.status()).toBe(PauseStatus.Pending);
    expect(asked.paid).toEqual([]);

    const done = await ask.reply("  note: asked of the desk\n");

    expect(done.status).toBe(ExecutionStatus.Finished);
    expect(asked.paid).toMatchObject([{ note: NOTE }]);
  });

  test("several are missing: the reply is their JSON object", async ({ app, recoverApp }) => {
    const ask = await askOf(app, recoverApp);
    expect(asked.sent[0]?.input).toMatchObject({ expectedReply: BOTH });

    const done = await ask.reply(JSON.stringify({ order: ORDER, note: NOTE }));

    expect(done.status).toBe(ExecutionStatus.Finished);
    expect(asked.paid).toEqual([{ order: ORDER, note: NOTE, decision: { approved: true } }]);
  });

  test("any other text is refused with what the ask waits for, never with a missing interpreter; the pause waits on", async ({
    app,
    recoverApp,
  }) => {
    const ask = await askOf(app, recoverApp);

    for (const text of [
      "pay seven, please",
      JSON.stringify({ order: ORDER }),
      JSON.stringify({ order: { ...ORDER, amount: -1 }, note: NOTE }),
      JSON.stringify({ order: ORDER, note: NOTE, extra: 1 }),
    ]) {
      const refused = await ask.refusal(text);
      expect(refused).toBeInstanceOf(PauseError.UninterpretableReply);
      expect(refused).toMatchObject({ expected: BOTH });
      expect((refused as Error).message).toContain(BOTH);
      expect((refused as Error).message).not.toContain(text);
      expect(await ask.status()).toBe(PauseStatus.Pending);
    }
    expect(asked.paid).toEqual([]);

    expect((await ask.reply(JSON.stringify({ order: ORDER, note: NOTE }))).status).toBe(
      ExecutionStatus.Finished,
    );
  });

  test("a reply the channel's poll found is read the same way", async ({
    app,
    clock,
    recoverApp,
  }) => {
    const ask = await askOf(app, recoverApp, ["AskNoteDto"]);
    asked.pollOutcome = () => ChannelOutcome.replied("note: from the poll", { actor: DESK.actor });

    await ask.restarted.ready();
    await clock.advance(span(minutes(2), seconds(10)));
    await until(() => asked.paid.length === 1);

    expect(asked.paid).toMatchObject([{ note: { note: "from the poll" } }]);
  });
});

describe("a reply to the ask, with the policy's code interpreter", () => {
  const test = testWith(AskCodeApplication, { storage: "listed" });

  test("it reads what is no JSON object; a JSON object never reaches it", async ({
    app,
    recoverApp,
  }) => {
    const ask = await askOf(app, recoverApp);

    const refused = await ask.refusal("whatever");
    expect(refused).toMatchObject({ kind: "uninterpretable-reply", expected: BOTH });
    expect(await ask.status()).toBe(PauseStatus.Pending);

    const done = await ask.reply("pay 7 for o-1, asked of the desk");
    expect(done.status).toBe(ExecutionStatus.Finished);
    expect(asked.paid).toMatchObject([{ order: ORDER, note: NOTE }]);
    expect(interpreted).toEqual(["whatever", "pay 7 for o-1, asked of the desk"]);
  });

  test("a free text goes to it, never straight to the step: what it does not understand is refused", async ({
    app,
    recoverApp,
  }) => {
    const ask = await askOf(app, recoverApp, ["AskNoteDto"]);
    const said = "wait, do NOT pay yet - which order is this?";

    expect(await ask.refusal(said)).toBeInstanceOf(PauseError.UninterpretableReply);

    expect(interpreted).toEqual([said]);
    expect(asked.paid).toEqual([]);
    expect(await ask.status()).toBe(PauseStatus.Pending);
  });

  test("one whose service is down has read nothing: the answer is delivered again, or polled again, and then recorded", async ({
    app,
    clock,
    recoverApp,
  }) => {
    const ask = await askOf(app, recoverApp);
    const said = "pay 7 for o-1, asked of the desk";
    const interpret = vi
      .spyOn(AskCodeInterpreter.prototype, "interpret")
      .mockRejectedValue(new Error("ECONNREFUSED"));
    onTestFinished(() => {
      interpret.mockRestore();
    });

    const now = clock.now();
    expect(channelRefusalOf(await ask.refusal(said), { answeredAt: now, now })).toEqual({
      reason: "not-possible-now",
      mayPass: true,
    });
    const refused: unknown[] = [];
    asked.pollOutcome = (poll) => {
      refused.push(...(poll?.refusedCandidateIds ?? []));
      return ChannelOutcome.replied(said, { actor: DESK.actor, candidateId: "comment-1" });
    };
    await ask.restarted.ready();
    await clock.advance(span(minutes(2), seconds(10)));
    await until(() => asked.polled === 1);
    expect(await ask.status()).toBe(PauseStatus.Pending);

    interpret.mockRestore();
    await clock.advance(minutes(10));
    await until(() => asked.paid.length === 1);

    expect(refused).toEqual([]);
    expect(asked.paid).toMatchObject([{ order: ORDER, note: NOTE }]);
  });

  test("the JSON object is read without it", async ({ app, recoverApp }) => {
    const ask = await askOf(app, recoverApp);

    await ask.reply(JSON.stringify({ order: ORDER, note: NOTE }));

    expect(interpreted).toEqual([]);
    expect(asked.paid).toHaveLength(1);
  });
});

describe("a reply to the ask, with the policy's model interpreter", () => {
  const test = testWith(AskModelApplication, { storage: "listed" });

  test("the model answers with the missing fields; its answer is validated too", async ({
    app,
    mockModel,
    recoverApp,
  }) => {
    mockModel(AskModelInterpreter).thenReturn(
      replyWith(HoldMissingInputSuppliedDto, { order: { ...ORDER, amount: -1 }, note: NOTE }),
      replyWith(HoldMissingInputSuppliedDto, { order: ORDER, note: NOTE }),
    );
    const ask = await askOf(app, recoverApp);

    expect(await ask.refusal("seven for o-1")).toMatchObject({
      kind: "uninterpretable-reply",
      expected: BOTH,
    });
    expect(await ask.status()).toBe(PauseStatus.Pending);
    const done = await ask.reply("seven for o-1, tell them it was asked of the desk");

    expect(done.status).toBe(ExecutionStatus.Finished);
    expect(asked.paid).toMatchObject([{ order: ORDER, note: NOTE }]);
  });
});

describe("the policy's interpreter at assembly", () => {
  it("a class that is no @ChannelInterpreter is refused", async () => {
    await expect(applicationOf(AskPlainApplication)).rejects.toThrow(
      /\[channel-interpreter\.not-an-interpreter\] pause target agboss-hold-missing-input names PlainReader/,
    );
  });

  it("agboss describe names it", async () => {
    const assembled = await applicationOf(AskCodeApplication);

    expect(describedDataOf(assembled, "").workflows[0]?.holdAsk).toMatchObject({
      enabled: true,
      channelInterpreter: "ask-code-channel-interpreter",
    });
    expect(holdAskLine(assembled.workflows[0]?.askMissingInput)).toBe(
      "hold ask: on via ask-e2e-ops-channel · interpreter ask-code-channel-interpreter",
    );
  });
});
