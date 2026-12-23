/**
 * #1626: the issuer's key cache — what it reads of an answer, when it asks again, and that it lets go of its timer.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  JwksCache,
  JwksUnavailableError,
  jwksUriOf,
} from "../../../src/http/control-plane/jwks-cache.js";
import { seconds, type Milliseconds } from "../../../src/units/index.js";
import { VirtualClock } from "../../../src/testing/index.js";
import { JwksServer } from "./jwt-fixture.js";

let jwks: JwksServer;
beforeEach(async () => {
  jwks = await JwksServer.start();
});
afterEach(async () => {
  await jwks.stop();
});

class WatchedClock extends VirtualClock {
  readonly signals: (AbortSignal | undefined)[] = [];
  override sleep(delay: Milliseconds, signal?: AbortSignal): Promise<void> {
    this.signals.push(signal);
    return super.sleep(delay, signal);
  }
}

const cacheOn = (clock: VirtualClock, uri = jwks.uri) =>
  new JwksCache({
    uri,
    clock,
    ttl: seconds(60),
    refreshGap: seconds(10),
    fetchTimeout: seconds(5),
    fetch,
  });
const key = (kid: string) => ({ kty: "EC", crv: "P-256", x: "AA", y: "AA", kid });

describe("#1626: JwksCache", () => {
  it("asks for JSON, and lets go of its timer once the issuer has answered", async () => {
    const clock = new WatchedClock();
    jwks.keys = [key("a")];
    await cacheOn(clock).keysFor("a");
    expect(jwks.accept).toBe("application/json");
    expect(clock.signals).toHaveLength(1);
    expect(clock.signals[0]?.aborted).toBe(true);
  });

  it("lets go of its timer when the issuer fails, too", async () => {
    const clock = new WatchedClock();
    jwks.status = 500;
    await expect(cacheOn(clock).keysFor("a")).rejects.toThrow(JwksUnavailableError);
    expect(clock.signals[0]?.aborted).toBe(true);
  });

  it("names its error", async () => {
    jwks.status = 500;
    const error = await cacheOn(new VirtualClock())
      .keysFor("a")
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(JwksUnavailableError);
    expect((error as Error).name).toBe("JwksUnavailableError");
  });

  it("keeps the objects of the set, drops what is not one, and at most a hundred", async () => {
    jwks.body = JSON.stringify({
      keys: [
        1,
        null,
        "k",
        [],
        key("a"),
        ...Array.from({ length: 120 }, (_, index) => key(`k${String(index)}`)),
      ],
    });
    const keys = await cacheOn(new VirtualClock()).keysFor(undefined);
    expect(keys).toHaveLength(100);
    expect(keys[0]).toMatchObject({ kid: "a" });
    expect(keys.every((entry) => typeof entry === "object")).toBe(true);
  });

  it.each(["null", "7", '"keys"', "[]", "{}", '{"keys":{}}', '{"keys":"x"}', "not json", ""])(
    "refuses the answer %j",
    async (body) => {
      jwks.body = body;
      await expect(cacheOn(new VirtualClock()).keysFor(undefined)).rejects.toThrow(
        JwksUnavailableError,
      );
    },
  );

  it("refuses an answer over its bound, and an answer at it that is a key set", async () => {
    const pad = (size: number) => JSON.stringify({ keys: [], pad: "x".repeat(size - 20) });
    jwks.body = pad(256 * 1024);
    expect(await cacheOn(new VirtualClock()).keysFor(undefined)).toEqual([]);
    jwks.body = pad(256 * 1024 + 1);
    await expect(cacheOn(new VirtualClock()).keysFor(undefined)).rejects.toThrow(
      JwksUnavailableError,
    );
  });

  it("does not ask again for a kid it holds, among several keys; a kid it lacks asks once the gap has passed", async () => {
    const clock = new VirtualClock();
    jwks.keys = [key("a"), key("b")];
    const cache = cacheOn(clock);
    expect(await cache.keysFor("b")).toEqual([key("b")]);
    expect(await cache.keysFor("a")).toEqual([key("a")]);
    expect(jwks.requests).toBe(1);
    expect(await cache.keysFor("c")).toEqual([]);
    expect(jwks.requests).toBe(1);
    await clock.advance(seconds(10));
    expect(await cache.keysFor("c")).toEqual([]);
    expect(jwks.requests).toBe(2);
  });

  it("asks for nothing when a known kid or no kid is read once the gap has passed", async () => {
    const clock = new VirtualClock();
    jwks.keys = [key("a"), key("b")];
    const cache = cacheOn(clock);
    await cache.keysFor("a");
    await clock.advance(seconds(10));
    expect(await cache.keysFor("b")).toEqual([key("b")]);
    expect(await cache.keysFor(undefined)).toHaveLength(2);
    expect(jwks.requests).toBe(1);
  });

  it("gives the keys of a kid, or all of them without one", async () => {
    jwks.keys = [key("a"), key("b"), key("a")];
    const cache = cacheOn(new VirtualClock());
    expect(await cache.keysFor(undefined)).toHaveLength(3);
    expect(await cache.keysFor("a")).toHaveLength(2);
  });

  it("waits for a fetch in flight, for a kid that is missing as for no keys at all", async () => {
    const clock = new VirtualClock();
    jwks.keys = [key("a")];
    const cache = cacheOn(clock);
    await cache.keysFor("a");
    jwks.keys = [key("a"), key("b")];
    await clock.advance(seconds(10));
    const [first, second] = await Promise.all([cache.keysFor("b"), cache.keysFor("b")]);
    expect(first).toEqual([key("b")]);
    expect(second).toEqual([key("b")]);
    expect(jwks.requests).toBe(2);
  });

  it("is told at once while the gap lasts after a failure, and asks again after it", async () => {
    const clock = new VirtualClock();
    const cache = cacheOn(clock);
    jwks.status = 503;
    await expect(cache.keysFor("a")).rejects.toThrow(JwksUnavailableError);
    await clock.advance(seconds(9));
    await expect(cache.keysFor("a")).rejects.toThrow(JwksUnavailableError);
    expect(jwks.requests).toBe(1);
    jwks.status = 200;
    jwks.keys = [key("a")];
    await clock.advance(seconds(1));
    expect(await cache.keysFor("a")).toEqual([key("a")]);
  });

  it("does not serve keys past their ttl, whether or not the issuer answers", async () => {
    const clock = new VirtualClock();
    jwks.keys = [key("a")];
    const cache = cacheOn(clock);
    await cache.keysFor("a");
    await clock.advance(seconds(59));
    expect(await cache.keysFor("a")).toHaveLength(1);
    expect(jwks.requests).toBe(1);
    jwks.status = 500;
    await clock.advance(seconds(1));
    await expect(cache.keysFor("a")).rejects.toThrow(JwksUnavailableError);
    await clock.advance(seconds(10));
    await expect(cache.keysFor("a")).rejects.toThrow(JwksUnavailableError);
  });

  it("leaves a kid unknown, not an outage, when a look for a new key fails", async () => {
    const clock = new VirtualClock();
    jwks.keys = [key("a")];
    const cache = cacheOn(clock);
    await cache.keysFor("a");
    await clock.advance(seconds(10));
    jwks.status = 500;
    expect(await cache.keysFor("new")).toEqual([]);
    expect(await cache.keysFor("a")).toEqual([key("a")]);
  });
});

describe("#1626: the key set's URL", () => {
  it.each([
    "https://user@issuer.example/jwks",
    "https://:pw@issuer.example/jwks",
    "https://u:p@issuer.example/jwks",
    "http://issuer.example/jwks",
  ])("refuses %s", (uri) => {
    expect(() => jwksUriOf(uri)).toThrow("[control.jwks-uri-insecure]");
  });
});
