/**
 * #1520: a decision from outside is taken whole or not at all. A key the answer does not have, at any depth, was dropped: a
 * misspelt `condition` became an approval without one. It is refused wherever a decision is read (a call, a channel's own
 * decision, its reply's interpreter), and the pause stays as it was; an answer that is recorded already is read as it is.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { answerValidatorOf } from "../../src/channels/decision.js";
import { channelRefusalOf } from "../../src/channel-transport.js";
import { wholeValueOf } from "../../src/dto/dropped-keys.js";
import { List, Nested, Text } from "../../src/dto/index.js";
import type { PauseRecord } from "../../src/infrastructure/pause-record.js";
import {
  ComponentKind,
  ExecutionStatus,
  PauseKind,
  PauseStatus,
  ValidationError,
} from "../../src/index.js";
import { PausedExecutionRepository } from "../../src/infrastructure/paused-execution.repository.js";
import { testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { execute } from "../helpers/flow.js";
import { pauseOf } from "../../src/testing/contracts/paused-execution-data.js";

import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  resetWorld,
  ReviewDecisionDto,
  ReviewStart,
  STORES,
  world,
} from "./fixtures/channel-answers.fixture.js";
import {
  BoardChannel,
  desk,
  DeskApplication,
  DeskStart,
  resetDesk,
} from "./fixtures/other-builds.fixture.js";

sqliteFilePerTest();
beforeEach(resetWorld);

const ANN = { actor: { id: "U-ANN" } };
const MISSPELT = { approved: true, conditon: "only the first crate" };

const errorOf = (run: Promise<unknown>): Promise<unknown> =>
  run.then(
    () => undefined,
    (error: unknown) => error,
  );

const reviewed = (app: TestApp) =>
  execute(app, ReviewStart, { orderId: "o-1" }, { threadId: "review-1" });

const statusOf = async (app: TestApp, pauseId: string) =>
  (await app.resolve(PausedExecutionRepository).findByTenantIdAndPauseId("default", pauseId))
    ?.status;

describe.each(STORES)("a misspelt key on the $store store", ({ application }) => {
  const test = testWith(application, { storage: "listed" });

  test("of an external task's decision is refused by name, and the pause waits for the right one", async ({
    app,
  }) => {
    await reviewed(app);
    const pauseId = world.sent[0]?.pauseId ?? "";

    const answer = { pauseId, decision: MISSPELT };
    for (const act of [() => app.resume(answer, ANN), () => app.enqueueResume(answer, ANN)]) {
      const refused = await errorOf(act());
      expect(refused).toBeInstanceOf(ValidationError.DtoInvalid);
      expect((refused as Error).message).toContain("conditon");
      expect((refused as Error).message).not.toContain("crate");
      expect(channelRefusalOf(refused, { answeredAt: new Date(0), now: new Date(0) })?.reason).toBe(
        "invalid-value",
      );
    }
    expect(await statusOf(app, pauseId)).toBe(PauseStatus.Pending);
    expect(world.shipped).toEqual([]);

    await app.resume(
      { pauseId, decision: { approved: true, condition: "only the first crate" } },
      ANN,
    );
    expect(world.shipped).toEqual(["o-1"]);
  });

  test("of a channel's decision at once fails the step, and nothing ships", async ({ app }) => {
    world.atOnce = MISSPELT;

    expect(await errorOf(reviewed(app))).toBeInstanceOf(Error);

    expect(world.shipped).toEqual([]);
  });

  test("a key given as undefined is no key: the decision is taken", async ({ app }) => {
    await reviewed(app);
    const pauseId = world.sent[0]?.pauseId ?? "";
    const decision = { approved: true, condition: undefined, note: undefined };

    const done = await app.resume({ pauseId, decision }, ANN);

    expect(done.status).toBe(ExecutionStatus.Finished);
  });
});

describe("the decision a reassigned pause's new channel gives at once", () => {
  const test = testWith(DeskApplication);

  /** Moves the desk's pause to the board, which decides `decision` at once; the id of the board's pause. */
  async function decidedByBoard(app: TestApp, decision: unknown): Promise<string> {
    resetDesk();
    await execute(app, DeskStart, { orderId: "o-1" }, { threadId: "desk-1" });
    desk.atOnce = decision;
    await errorOf(
      app.reassignPause({ pauseId: desk.sent[0]?.pauseId ?? "", channel: BoardChannel }, ANN),
    );
    expect(desk.sent.map(({ channel }) => channel)).toContain("board");
    return desk.sent.at(-1)?.pauseId ?? "";
  }

  test("is recorded when it is whole", async ({ app }) => {
    const pauseId = await decidedByBoard(app, { approved: true });
    expect(await statusOf(app, pauseId)).toBe(PauseStatus.Taken);
  });

  test("is not recorded with a misspelt key", async ({ app }) => {
    const pauseId = await decidedByBoard(app, MISSPELT);
    expect(await statusOf(app, pauseId)).toBe(PauseStatus.Pending);
  });
});

describe("the validator of a pause's answer", () => {
  const asked: PauseRecord = {
    ...pauseOf("1"),
    kind: PauseKind.ExternalTask,
    toolCall: undefined,
    target: "ask-task",
    component: {
      kind: ComponentKind.ExternalTask,
      name: "ask-tool",
      promptHash: "p",
      schemaHash: "s",
    },
  };

  it("of a question an agent asked through its tool refuses the key too", () => {
    const tools = () => ({ question: { answer: ReviewDecisionDto } }) as never;
    const validate = answerValidatorOf(asked, { tools });

    expect(validate({ approved: true, condition: "x" })).toEqual({
      approved: true,
      condition: "x",
    });
    expect(() => validate(MISSPELT)).toThrow(ValidationError.DtoInvalid);
  });
});

class PartDto {
  @Text({ prompt: "the part" })
  name!: string;

  @Text({ prompt: "its unit", default: "piece" })
  unit!: string;
}

class OrderDto {
  @Nested(PartDto, { prompt: "the main part" })
  main!: PartDto;

  @List(PartDto, { prompt: "the others", default: [] })
  others!: PartDto[];
}

describe("wholeValueOf", () => {
  it("takes a value with every key the DTO has, a default left out", () => {
    expect(wholeValueOf(OrderDto, { main: { name: "a" } })).toEqual({
      main: { name: "a", unit: "piece" },
      others: [],
    });
  });

  it("refuses unknown keys at any depth, each with its path", () => {
    const given = { main: { name: "a", unti: "kg" }, others: [{ name: "b", unt: "g" }] };
    expect(() => wholeValueOf(OrderDto, given)).toThrow(/main\.unti.*is no field of it/su);
    expect(() => wholeValueOf(OrderDto, given)).toThrow(/others.*0.*unt/su);
  });
});
