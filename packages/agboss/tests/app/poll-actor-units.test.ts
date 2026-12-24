/**
 * #1520 — the actor a channel's `poll()` names, checked before anything reads or writes it: a new `{ id, orgId? }` of
 * key texts on a delegate's pause, else `PauseError.PermissionDenied` naming the pause by its key and the rule, never the
 * text; which refusals leave a polled pause pending; and whose answer asks the target's `permitAnswer`.
 */
import { describe, expect, it } from "vitest";
import { isPersonsAnswer } from "../../src/app/answer-permit.js";
import { isPollRejection, polledActorOf } from "../../src/app/poll-actor.js";
import { ValidationError } from "../../src/core/error-families/effect-errors.js";
import { PauseError } from "../../src/core/error-families/pause-errors.js";
import { pauseKeyOf, PauseResolution } from "../../src/infrastructure/pause-record.js";
import { PauseRespondent } from "../../src/pause/respondent.js";
import { pauseOf } from "../../src/testing/contracts/paused-execution-data.js";

const pause = pauseOf("p1");
const key = pauseKeyOf("default", "p1");
const refusalOf = (actor: unknown, of = pause): unknown => {
  try {
    polledActorOf(of, { actor });
  } catch (error) {
    return error;
  }
  return undefined;
};

describe("#1520 the actor a poll names", () => {
  it("none named: no actor, whatever the pause", () => {
    expect(polledActorOf(pause, {})).toBeUndefined();
    expect(polledActorOf(pause, { actor: undefined })).toBeUndefined();
    expect(polledActorOf({ ...pause, respondent: PauseRespondent.Owner }, {})).toBeUndefined();
  });

  it("a new { id, orgId? } of what was given: no other field, never the object the channel holds", () => {
    const given = { id: "github:octocat", orgId: "github-org:agbossjs", email: "x@example.com" };
    const kept = polledActorOf(pause, { actor: given });
    expect(kept).toStrictEqual({ id: "github:octocat", orgId: "github-org:agbossjs" });
    expect(kept).not.toBe(given);
    expect(polledActorOf(pause, { actor: { id: "github:hubot" } })).toStrictEqual({
      id: "github:hubot",
    });
    expect(polledActorOf(pause, { actor: { id: "a b", orgId: undefined } })).toStrictEqual({
      id: "a b",
    });
  });

  it.each([
    ["a text", "github:octocat", "actor must be { id, orgId? }"],
    ["null", null, "actor must be { id, orgId? }"],
    ["a list", [{ id: "x" }], "actor must be { id, orgId? }"],
    ["no id", {}, "actor.id must be a text"],
    ["an id that is no text", { id: 7 }, "actor.id must be a text"],
    [
      "an empty id",
      { id: "" },
      "actor.id breaks a key's text rule: it must be 1 to 200 characters (UTF-16 code units)",
    ],
    [
      "an id with a zero-width space",
      { id: "a​b" },
      "actor.id breaks a key's text rule: it contains a format character",
    ],
    ["an orgId that is no text", { id: "a", orgId: 1 }, "actor.orgId must be a text"],
    [
      "an orgId with an edge space",
      { id: "a", orgId: "o " },
      "actor.orgId breaks a key's text rule: it starts or ends with a space",
    ],
  ])(
    "%s is refused, naming the pause by its key and the rule, never the text",
    (_name, actor, problem) => {
      const refused = refusalOf(actor);
      expect(refused).toBeInstanceOf(PauseError.PermissionDenied);
      expect((refused as Error).message).toContain(
        `pause ${key}: the actor its channel's poll named is refused (${problem}`,
      );
      expect((refused as Error).message).not.toContain("p1");
    },
  );

  it("on a pause its thread's owner answers, or one that names no respondent, any actor is refused", () => {
    for (const respondent of [PauseRespondent.Owner, undefined]) {
      const refused = refusalOf(
        { id: "github:octocat" },
        { ...pause, respondent: respondent as never },
      );
      expect(refused).toBeInstanceOf(PauseError.PermissionDenied);
      expect((refused as Error).message).toBe(
        `pause ${key} is answered by the thread's owner (refund-tool-approval): a poll names no actor for it`,
      );
    }
  });
});

describe("#1520 which refusals leave a polled pause pending", () => {
  it("who answered, or a reply no interpreter read; nothing else", () => {
    expect(isPollRejection(new PauseError.PermissionDenied({ message: "no" }))).toBe(true);
    expect(isPollRejection(new PauseError.UninterpretableReply({ message: "?" }))).toBe(true);
    const down = new Error("the directory is down");
    expect(isPollRejection(new PauseError.PermissionDenied({ message: "?", cause: down }))).toBe(
      false,
    );
    expect(
      isPollRejection(new PauseError.UninterpretableReply({ message: "?", cause: down })),
    ).toBe(false);
    expect(
      isPollRejection(
        new PauseError.UninterpretableReply({
          message: "?",
          cause: new ValidationError.DtoInvalid({ dto: "x", issues: [] }),
        }),
      ),
    ).toBe(true);
    expect(isPollRejection(new PauseError.UnknownPause({ message: "gone" }))).toBe(false);
    expect(isPollRejection(new Error("the store is down"))).toBe(false);
    expect(isPollRejection(undefined)).toBe(false);
  });
});

describe("#1307c, #1520 whose answer asks permitAnswer", () => {
  it.each([
    [PauseResolution.Replied, undefined, true],
    [PauseResolution.Replied, { id: "dana" }, true],
    [PauseResolution.DecidedOnPoll, { id: "github:octocat" }, true],
    [PauseResolution.DecidedOnPoll, undefined, false],
    [PauseResolution.Decided, { id: "a-channel" }, false],
    [PauseResolution.DecidedOnExpiry, undefined, false],
  ])("%s with actor %j: %s", (source, actor, asks) => {
    expect(isPersonsAnswer(source, actor)).toBe(asks);
  });
});
