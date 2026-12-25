import { describe, expect, it } from "vitest";
import { makerOfAttempt, mintedOwner } from "../../src/infrastructure/attempt-owner.js";

/** Who made an attempt of an outbound call, as its owner id says (#1621). */

const recorder = { executionId: "execution-a", step: { nodeId: "charge", visitNumber: 1 } };
const foundWith = (attempt: number, attemptOwner: string) => ({
  ...recorder,
  attempt,
  attemptOwner,
});
const maker = { executionId: "execution@b#1", nodeId: "pay", visitNumber: 2 };

describe("the owner of an attempt", () => {
  it("names the step that made it, whatever characters its id has", () => {
    const owner = mintedOwner(maker);
    expect(makerOfAttempt(foundWith(2, owner), "another")).toEqual({
      executionId: maker.executionId,
      step: maker,
    });
    expect(mintedOwner(maker)).not.toBe(owner);
  });

  it("is the recorder's for the first attempt, whatever it says", () => {
    expect(makerOfAttempt(foundWith(1, mintedOwner(maker)), "another").executionId).toBe(
      "execution-a",
    );
  });

  it("names the item of a step launched once per item, for the first attempt too", () => {
    const item = { ...maker, itemIndex: 3 };
    const owner = mintedOwner(item);
    expect(makerOfAttempt(foundWith(2, owner), "another").step).toEqual(item);
    expect(makerOfAttempt(foundWith(1, owner), "another").step).toMatchObject({ itemIndex: 3 });
  });

  it("fits a column of 255 characters: a longer id is still told from another", () => {
    const long = { ...maker, executionId: "x".repeat(255) };
    const owner = mintedOwner(long);
    expect(owner.length).toBeLessThanOrEqual(255);
    expect(makerOfAttempt(foundWith(2, owner), long.executionId).executionId).toBe(
      long.executionId,
    );
    const seen = makerOfAttempt(foundWith(2, owner), "another");
    expect(seen.executionId).toMatch(/^sha256:[0-9a-f]{64}$/u);
    expect(seen.step).toBeUndefined();
  });

  it.each([
    ["an id of an earlier version", crypto.randomUUID()],
    ["one minted for nobody", mintedOwner(undefined)],
    ["no JSON", `${crypto.randomUUID()}@{`],
    ["another JSON", `${crypto.randomUUID()}@{"executionId":"execution-b"}`],
    ["a wrong field", `${crypto.randomUUID()}@["execution-b","pay","2"]`],
    ["no digest", `${crypto.randomUUID()}#abc`],
    ["nothing", ""],
  ])("says nothing of a later attempt: %s", (_case, owner) => {
    expect(makerOfAttempt(foundWith(2, owner), "another").executionId).toBeUndefined();
  });
});
