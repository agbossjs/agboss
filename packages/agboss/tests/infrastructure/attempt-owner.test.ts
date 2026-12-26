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
    expect(owner.endsWith(',"pay",2]')).toBe(true);
    expect(makerOfAttempt(foundWith(2, owner), "another")).toStrictEqual({
      executionId: maker.executionId,
      step: maker,
    });
    expect(mintedOwner(maker)).not.toBe(owner);
  });

  it("is the recorder's for the first attempt, whatever it says", () => {
    const first = makerOfAttempt(foundWith(1, mintedOwner(maker)), "another");
    expect(first.executionId).toBe("execution-a");
    expect(first.step).toStrictEqual({
      executionId: "execution-a",
      nodeId: "charge",
      visitNumber: 1,
    });
    expect(makerOfAttempt(foundWith(1, `${crypto.randomUUID()}@{`), "another").step).toStrictEqual({
      executionId: "execution-a",
      nodeId: "charge",
      visitNumber: 1,
    });
    expect(
      makerOfAttempt(foundWith(1, `${crypto.randomUUID()}#["a","b",1,9]`), "another").step,
    ).toStrictEqual({ executionId: "execution-a", nodeId: "charge", visitNumber: 1 });
    expect(
      makerOfAttempt({ attempt: 1, attemptOwner: mintedOwner(maker), executionId: "e" }, "another")
        .step,
    ).toBeUndefined();
    expect(
      makerOfAttempt(
        { attempt: 1, attemptOwner: mintedOwner(maker), step: { nodeId: "c", visitNumber: 1 } },
        "another",
      ).step,
    ).toBeUndefined();
  });

  it("names the item of a step launched once per item, for the first attempt too", () => {
    const item = { ...maker, itemIndex: 3 };
    const owner = mintedOwner(item);
    expect(makerOfAttempt(foundWith(2, owner), "another").step).toStrictEqual(item);
    expect(makerOfAttempt(foundWith(1, owner), "another").step).toMatchObject({ itemIndex: 3 });
    expect(
      makerOfAttempt(foundWith(2, `${crypto.randomUUID()}@["execution-b","pay",2,"3"]`), "another")
        .step,
    ).toStrictEqual({ executionId: "execution-b", nodeId: "pay", visitNumber: 2 });
  });

  it("fits a column of 255 characters: a longer id is still told from another", () => {
    const overhead = `${crypto.randomUUID()}@${JSON.stringify(["", "pay", 2])}`.length;
    const exact = { ...maker, executionId: "x".repeat(255 - overhead) };
    const exactOwner = mintedOwner(exact);
    expect(exactOwner.length).toBe(255);
    expect(exactOwner[36]).toBe("@");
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
    ["undefined", undefined],
    ["no JSON", `${crypto.randomUUID()}@{`],
    ["another JSON", `${crypto.randomUUID()}@{"executionId":"execution-b"}`],
    ["a wrong field", `${crypto.randomUUID()}@["execution-b","pay","2"]`],
    ["a non-string execution id", `${crypto.randomUUID()}@[1,"pay",2]`],
    ["a non-string node id", `${crypto.randomUUID()}@["execution-b",1,2]`],
    ["no digest", `${crypto.randomUUID()}#abc`],
    ["a digest with a prefix", `${crypto.randomUUID()}#xsha256:${"a".repeat(64)}`],
    ["a digest with a suffix", `${crypto.randomUUID()}#sha256:${"a".repeat(64)}x`],
    ["a digest under @", `${crypto.randomUUID()}@sha256:${"a".repeat(64)}`],
    ["a step under #", `${crypto.randomUUID()}#["execution-b","pay",2]`],
    ["nothing", ""],
  ])("says nothing of a later attempt: %s", (_case, owner) => {
    expect(
      makerOfAttempt({ ...recorder, attempt: 2, attemptOwner: owner }, "another").executionId,
    ).toBeUndefined();
  });
});
