/**
 * #1619: a store of one's own is bounded in time by the framework — at the start, at a refresh and at the close —, and a JSON
 * number that a parser cannot hold exactly is no secret.
 */
import { setImmediate as turn } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { startSecretRotation } from "../../src/application/secret-rotation.js";
import type { SecretDriver } from "../../src/cloud/secret-driver.js";
import { configureSecrets, defineEnv } from "../../src/environments/define-env.js";
import { mergedSecrets } from "../../src/environments/overrides.js";
import { secret } from "../../src/environments/secret.js";
import { valueOfPayload } from "../../src/environments/secret-payload.js";
import {
  DEFAULT_STORE_TIMEOUT,
  SecretRotationManager,
  type SecretSourceProvider,
} from "../../src/environments/secret-runtime.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { minutes, seconds } from "../../src/units/index.js";

const settled = async (): Promise<void> => {
  for (let i = 0; i < 30; i += 1) await turn();
};
const isEnded = (promise: Promise<unknown>): Promise<boolean> =>
  Promise.race([
    promise.then(
      () => true,
      () => true,
    ),
    settled().then(() => false),
  ]);

/** A store that answers its first `answers` calls and never again. */
function silentAfter(answers: number) {
  const state = { asked: 0, signals: [] as AbortSignal[] };
  const provider: SecretSourceProvider = {
    kind: "own",
    describes: "own store",
    resolve: (_target, { signal }) => {
      state.asked += 1;
      state.signals.push(signal);
      return state.asked <= answers
        ? Promise.resolve({ value: "v" })
        : new Promise(() => undefined);
    },
  };
  return { state, provider };
}

const env = defineEnv({ apiKey: secret("BOUNDS_KEY") });
const startOf = (
  source: SecretSourceProvider | SecretDriver,
  clock: VirtualClock,
  options: Parameters<typeof configureSecrets>[3] = {},
) =>
  startSecretRotation(mergedSecrets([configureSecrets(env, source, { apiKey: "s" }, options)]), {
    clock,
    fetch,
    processEnv: {},
  });

describe("#1619: a store that never answers", () => {
  it("fails the start after ten seconds by default, naming the key and the store", async () => {
    const clock = new VirtualClock();
    const { provider, state } = silentAfter(0);
    const failure = startOf(provider, clock).catch((error: unknown) => error);

    await clock.advance(seconds(9));
    expect(await isEnded(failure)).toBe(false);
    await clock.advance(seconds(1));

    expect(DEFAULT_STORE_TIMEOUT).toBe(seconds(10));
    expect(((await failure) as Error).message).toBe(
      "[environment.secret-fetch-failed] apiKey: own store answered an error for s (own store did not answer within 10000 ms)",
    );
    expect(state.signals[0]?.aborted).toBe(true);
  });

  it("the bound is configureSecrets' timeout when it gives one", async () => {
    const clock = new VirtualClock();
    const failure = startOf(silentAfter(0).provider, clock, { timeout: minutes(1) }).catch(
      (error: unknown) => error,
    );
    await clock.advance(seconds(59));
    expect(await isEnded(failure)).toBe(false);
    await clock.advance(seconds(1));
    expect(((await failure) as Error).message).toContain("did not answer within 60000 ms");
  });

  it("a driver bounds its own requests: only a timeout given to configureSecrets bounds it as a whole", async () => {
    const driver = (provider: SecretSourceProvider): SecretDriver => ({
      kind: "vault",
      describes: "own driver",
      refreshInterval: minutes(15),
      parameters: {},
      secrets: {},
      create: () => provider,
    });
    const clock = new VirtualClock();
    const free = startOf(driver(silentAfter(0).provider), clock);
    const bound = startOf(driver(silentAfter(0).provider), clock, { timeout: seconds(30) });
    void free.catch(() => undefined);
    void bound.catch(() => undefined);
    await clock.advance(seconds(30));
    expect(await isEnded(free)).toBe(false);
    expect(await isEnded(bound)).toBe(true);
  });

  it("a refresh ends as a failure, warns and is tried again; the value in hand is served", async () => {
    const clock = new VirtualClock();
    const warned: string[] = [];
    const { provider, state } = silentAfter(1);
    const manager = new SecretRotationManager({
      clock,
      fetch,
      random: () => 1,
      log: {
        info: () => undefined,
        error: () => undefined,
        warn: (_code, message) => {
          warned.push(message);
        },
      },
    });
    const held = await manager.start([
      { key: "a", secretId: "s", refreshInterval: seconds(5), provider, timeout: seconds(2) },
    ]);
    await clock.advance(seconds(5));
    await clock.advance(seconds(2));
    await settled();
    expect(warned).toEqual([
      "a: own store answered an error for s (own store did not answer within 2000 ms)",
    ]);
    await clock.advance(seconds(1));
    expect(state.asked).toBe(3);
    expect([...held.values()][0]?.reveal()).toBe("v");

    expect(await isEnded(manager.close())).toBe(true);
  });

  it("a close while the start waits ends the start", async () => {
    const manager = new SecretRotationManager({ clock: new VirtualClock(), fetch });
    const start = manager.start([{ key: "a", secretId: "s", provider: silentAfter(0).provider }]);
    void start.catch(() => undefined);
    await manager.close();
    expect(await isEnded(start)).toBe(true);
  });
});

describe("#1619: a number of a JSON secret", () => {
  it.each([
    ["1234", "1234"],
    ["9007199254740991", "9007199254740991"],
    ["12345678901234567890", undefined],
    ["0.1", undefined],
  ])("%s is read as %s", (number, value) => {
    expect(valueOfPayload(`{"pin":${number}}`, "pin")).toBe(value);
  });
});

describe("#1619: the line break a file ends with", () => {
  const revealed = async (payload: string, sealing?: ReadonlySet<string>) => {
    const provider: SecretSourceProvider = {
      kind: "own",
      describes: "own store",
      resolve: () => Promise.resolve({ value: payload }),
    };
    const rotation = await startSecretRotation(
      mergedSecrets([
        configureSecrets(env, provider, {
          apiKey: payload.startsWith("{") ? { secretId: "s", jsonKey: "k" } : "s",
        }),
      ]),
      { clock: new VirtualClock(), fetch, processEnv: {}, ...(sealing && { sealing }) },
    );
    const value = rotation?.secrets.get(env.apiKey)?.reveal();
    await rotation?.close();
    return value;
  };

  it.each([
    ["key\n", "key"],
    ["key\r\n", "key"],
    ["key\n\n", "key\n"],
    [" key ", " key "],
    ['{"k":"key\\n"}', "key"],
  ])("one is no part of a secret, whole or a field: %j is %j", async (payload, value) => {
    expect(await revealed(payload)).toBe(value);
  });

  it("a secret of nothing else is no usable value", async () => {
    await expect(revealed("\n")).rejects.toThrow("answered no usable value");
  });

  it("a key stored data is sealed under is kept as the store gives it: its white space is refused, not dropped", async () => {
    expect(await revealed("key\n", new Set(["BOUNDS_KEY"]))).toBe("key\n");
  });
});
