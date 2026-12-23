/**
 * #1619: what a pool is told of a database token — when the next renewal is worth asking for, no token past its end — and a login
 * refused twice in a row, whose AWS keys are dropped with the token.
 */
import { setImmediate as nextTurn } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { RdsIamAuth } from "../../src/cloud/db-iam-auth.js";
import { MongoIamAuth } from "../../src/cloud/db-mongo-auth.js";
import { minutes, seconds } from "../../src/units/index.js";
import { credentialsJson, isoIn, newClock, on, routed } from "./cloud.fixture.js";

const POD = "http://169.254.170.23/v1/credentials";
const settled = async (): Promise<void> => {
  for (let turn = 0; turn < 20; turn += 1) await nextTurn();
};

/** An RDS source over keys that live `life` seconds, from a service that can be made to fail. */
function sourceOver(life: number) {
  const clock = newClock();
  const state = { asked: 0, isDown: false };
  const stub = routed(
    on("GET", POD, () => {
      state.asked += 1;
      return state.isDown
        ? new Response("no", { status: 500 })
        : Response.json(credentialsJson(`KEY${String(state.asked)}`, isoIn(clock, life)));
    }),
  );
  const context = {
    url: "postgres://u@db.internal/app",
    clock,
    fetch: stub.fetch,
    environment: { AWS_CONTAINER_CREDENTIALS_FULL_URI: POD },
  };
  const source = RdsIamAuth({ region: "eu-west-1" }).createSource({ region: "eu-west-1" }, context);
  const mongo = MongoIamAuth({ kind: "aws-iam", region: "eu-west-1" }).createSource(
    { region: "eu-west-1" },
    context,
  );
  return { clock, state, source, mongo };
}

describe("#1619: nextRefreshInMs is when a renewal is worth asking for", () => {
  it("is the end of the backoff while the renewal of the keys fails, never 0 over and over", async () => {
    const { clock, state, mongo } = sourceOver(420);
    await mongo.credentials();
    state.isDown = true;
    await clock.advance(minutes(2));
    expect(mongo.nextRefreshInMs()).toBe(0);

    await mongo.credentials();
    expect(mongo.nextRefreshInMs()).toBeGreaterThanOrEqual(seconds(1));
    await settled();
    expect(mongo.nextRefreshInMs()).toBe(seconds(1));
    await clock.advance(seconds(1));
    await mongo.credentials();
    await settled();
    expect(mongo.nextRefreshInMs()).toBe(seconds(2));
  });

  it("a token signed again with keys that near their end is not due again at once", async () => {
    const { clock, state, source } = sourceOver(420);
    await source.token();
    state.isDown = true;
    await clock.advance(minutes(2));
    expect(source.nextRefreshInMs()).toBe(0);

    await source.token();
    await settled();
    expect(source.nextRefreshInMs()).toBe(minutes(1));
  });

  it("is half the life of a token that lives less than five minutes, for a pool and for MongoDB", async () => {
    const { source, mongo } = sourceOver(100);
    await source.token();
    expect(source.nextRefreshInMs()).toBe(seconds(50));
    await mongo.credentials();
    expect(mongo.nextRefreshInMs()).toBe(seconds(50));
  });
});

describe("#1619: peekToken", () => {
  it("gives nothing once the token has ended", async () => {
    const { clock, state, source } = sourceOver(100);
    const token = await source.token();
    expect(source.peekToken()).toBe(token);
    state.isDown = true;
    await clock.advance(seconds(100));
    expect(source.peekToken()).toBeUndefined();
  });
});

describe("#1619: a token refused twice in a row", () => {
  it("drops the AWS keys it was signed with, at most once a minute", async () => {
    const { clock, state, source } = sourceOver(6 * 3600);
    const refuse = async (): Promise<string> => {
      const token = await source.token();
      source.rejected(token);
      await clock.advance(seconds(2));
      return token;
    };
    expect(await refuse()).toContain("KEY1");
    expect(await refuse()).toContain("KEY1");
    expect(await refuse()).toContain("KEY2");
    expect(await refuse()).toContain("KEY2");
    expect(await refuse()).toContain("KEY2");
    expect(state.asked).toBe(2);

    await clock.advance(minutes(1));
    expect(await refuse()).toContain("KEY2");
    expect(await refuse()).toContain("KEY3");
  });

  it("a refusal of a token that is no longer the one held counts for nothing", async () => {
    const { source, state } = sourceOver(6 * 3600);
    const token = await source.token();
    source.rejected(token);
    source.rejected(token);
    source.rejected("another");
    await source.token();
    expect(state.asked).toBe(1);
  });
});
