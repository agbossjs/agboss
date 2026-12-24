/**
 * #1619: a `Secret` that rotates while the application runs — fetched fail-closed at start, renewed on the
 * clock fail-open, renewed at once and once when the server refused it, and still when the application closes.
 */
import { setImmediate as nextTurn } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import {
  SecretRotationManager,
  SecretUnavailableError,
  secretInvalidate,
  type SecretBinding,
  type SecretSourceProvider,
  type SecretValueLease,
} from "../../src/environments/secret-runtime.js";
import { secretDoubted } from "../../src/environments/secret-verdicts.js";
import { Ttl, minutes, seconds } from "../../src/units/index.js";
import { ownStoreError, SecretStoreError } from "../../src/cloud/secret-request.js";
import { VirtualClock } from "../../src/testing/clock.js";

const settled = async (): Promise<void> => {
  for (let turn = 0; turn < 20; turn += 1) await nextTurn();
};

class RefusedError extends Error {
  constructor(
    readonly status: number,
    body: string,
  ) {
    super(body);
  }
}

/** A secret store that answers what it is told, one answer per call, the last one again. */
function storeOf(...answers: readonly (string | SecretValueLease | Error)[]) {
  const asked: { secretId: string; version?: string | undefined; signal: AbortSignal }[] = [];
  const provider: SecretSourceProvider = {
    kind: "fake",
    describes: "fake store",
    resolve(target, context) {
      asked.push({ secretId: target.secretId, version: target.version, signal: context.signal });
      const answer = answers[Math.min(asked.length - 1, answers.length - 1)];
      if (answer instanceof Error) return Promise.reject(answer);
      return Promise.resolve(
        typeof answer === "string" ? { value: answer } : (answer ?? { value: "" }),
      );
    },
  };
  return { provider, asked };
}

const bindingOf = (
  provider: SecretSourceProvider,
  extra: Partial<SecretBinding> & { key?: string } = {},
): SecretBinding => ({ key: "apiKey", provider, secretId: "prod/llm", ...extra });

function managerOf() {
  const clock = new VirtualClock();
  const warnings: { code: string; message: string }[] = [];
  const manager = new SecretRotationManager({
    clock,
    fetch: () => Promise.reject(new Error("no network in a test")),
    random: () => 1,
    log: {
      info: () => undefined,
      error: () => undefined,
      warn: (code, message) => {
        warnings.push({ code, message });
      },
    },
  });
  return { clock, manager, warnings };
}

const first = <T>(map: ReadonlyMap<unknown, T>): T => [...map.values()][0] as T;

describe("#1619: the start fetch is fail-closed", () => {
  it("holds the secret of each binding, printing as *** and revealing the value", async () => {
    const { manager } = managerOf();
    const { provider } = storeOf("v1");

    const held = await manager.start([bindingOf(provider)]);

    const secret = first(held);
    expect(secret.reveal()).toBe("v1");
    expect(String(secret)).toBe("***");
    await manager.close();
  });

  it("fails naming the key, the store and the secret id and the status — never what the store said", async () => {
    const { manager } = managerOf();
    const { provider } = storeOf(
      new SecretStoreError({
        message: "store answered 503",
        status: 503,
        cause: new Error("BODY-WITH-SECRET-TEXT"),
      }),
    );

    const failure = await manager.start([bindingOf(provider)]).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ConfigError.Environment);
    const message = (failure as Error).message;
    expect(message).toBe(
      "[environment.secret-fetch-failed] apiKey: fake store answered an error for prod/llm (status 503)",
    );
    expect(message).not.toContain("BODY-WITH-SECRET-TEXT");
  });

  it("names no status for an error that has none", async () => {
    const { manager } = managerOf();
    const { provider } = storeOf(new Error("socket said TOKEN-123"));

    const failure = await manager.start([bindingOf(provider)]).catch((error: unknown) => error);

    expect((failure as Error).message).toBe(
      "[environment.secret-fetch-failed] apiKey: fake store answered an error for prod/llm",
    );
  });

  it("stops everything it started when one binding fails: nothing is fetched afterwards", async () => {
    const { manager, clock } = managerOf();
    const ok = storeOf("fine");
    const bad = storeOf(new Error("down"));

    await expect(
      manager.start([
        bindingOf(ok.provider, { refreshInterval: seconds(5) }),
        bindingOf(bad.provider, { key: "other" }),
      ]),
    ).rejects.toBeInstanceOf(ConfigError.Environment);
    await clock.advance(minutes(10));

    expect(ok.asked.every((one) => one.signal.aborted)).toBe(true);
    expect(ok.asked).toHaveLength(1);
  });
});

describe("#1619: a JSON secret", () => {
  const payload = JSON.stringify({
    host: "db.internal",
    user: "app",
    port: 5432,
    nested: { a: 1 },
  });

  it("is fetched once for any number of keys, and each takes its own property", async () => {
    const { manager } = managerOf();
    const { provider, asked } = storeOf(payload);

    const held = await manager.start([
      bindingOf(provider, { key: "host", jsonKey: "host" }),
      bindingOf(provider, { key: "user", jsonKey: "user" }),
      bindingOf(provider, { key: "port", jsonKey: "port" }),
    ]);

    expect([...held.values()].map((secret) => secret.reveal())).toEqual([
      "db.internal",
      "app",
      "5432",
    ]);
    expect(asked).toHaveLength(1);
    await manager.close();
  });

  it("is fetched once per version: another version is another fetch", async () => {
    const { manager } = managerOf();
    const { provider, asked } = storeOf(payload);

    await manager.start([
      bindingOf(provider, { key: "a", jsonKey: "host" }),
      bindingOf(provider, { key: "b", jsonKey: "host", version: "3" }),
    ]);

    expect(asked.map((one) => one.version)).toEqual([undefined, "3"]);
    await manager.close();
  });

  it.each([
    ["a missing property", payload, "absent"],
    ["a property that is no text or number", payload, "nested"],
    ["malformed JSON", "{not json SECRET-IN-PAYLOAD", "host"],
    ["JSON that is no object", '"SECRET-IN-PAYLOAD"', "host"],
  ])("fails for %s without quoting the payload", async (_what, body, jsonKey) => {
    const { manager } = managerOf();
    const { provider } = storeOf(body);

    const failure = await manager
      .start([bindingOf(provider, { jsonKey })])
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ConfigError.Environment);
    expect((failure as Error).message).toBe(
      `[environment.secret-fetch-failed] apiKey: fake store answered no usable value for prod/llm (#${jsonKey})`,
    );
  });
});

describe("#1619: a store whose secrets are objects of keys", () => {
  const withDefault = (answer: string) => ({
    ...storeOf(answer).provider,
    defaultJsonKey: "value",
  });

  it("reads the default key when a binding names none", async () => {
    const { manager } = managerOf();
    const held = await manager.start([bindingOf(withDefault('{"value":"v","other":"o"}'))]);
    expect(first(held).reveal()).toBe("v");
  });

  it("reads the only key of an object that has no default key", async () => {
    const { manager } = managerOf();
    const held = await manager.start([bindingOf(withDefault('{"password":"p"}'))]);
    expect(first(held).reveal()).toBe("p");
  });

  it("refuses an object of several keys, none of them the default, without quoting it", async () => {
    const { manager } = managerOf();
    const failure = await manager
      .start([bindingOf(withDefault('{"a":"SECRET-A","b":"SECRET-B"}'))])
      .catch((error: unknown) => error);
    expect((failure as Error).message).toBe(
      "[environment.secret-fetch-failed] apiKey: fake store answered no usable value for prod/llm",
    );
  });

  it("lets a binding's own key win over the default", async () => {
    const { manager } = managerOf();
    const held = await manager.start([
      bindingOf(withDefault('{"value":"v","key":"k"}'), { jsonKey: "key" }),
    ]);
    expect(first(held).reveal()).toBe("k");
  });
});

describe("#1619: the background refresh is fail-open", () => {
  it("renews the value on the clock after the refresh interval, for every reader of the secret", async () => {
    const { manager, clock } = managerOf();
    const { provider, asked } = storeOf("v1", "v2");
    const held = await manager.start([bindingOf(provider, { refreshInterval: seconds(5) })]);
    const secret = first(held);

    await clock.advance(seconds(4));
    expect(secret.reveal()).toBe("v1");
    await clock.advance(seconds(1));
    expect(secret.reveal()).toBe("v2");
    expect(asked).toHaveLength(2);
    await manager.close();
  });

  it("renews sooner than the interval when the lease says it ends sooner: at 80 % of its ttl", async () => {
    const { manager, clock } = managerOf();
    const { provider, asked } = storeOf(
      { value: "v1", ttl: seconds(10) },
      { value: "v2", ttl: seconds(10) },
    );
    await manager.start([bindingOf(provider, { refreshInterval: minutes(15) })]);

    await clock.advance(seconds(7));
    expect(asked).toHaveLength(1);
    await clock.advance(seconds(1));
    expect(asked).toHaveLength(2);
    await manager.close();
  });

  it("jitters the wait down by at most a tenth, never past the due time", async () => {
    const clock = new VirtualClock();
    const manager = new SecretRotationManager({
      clock,
      fetch: () => Promise.reject(new Error("none")),
      random: () => 0,
    });
    const { provider, asked } = storeOf("v1", "v2");
    await manager.start([bindingOf(provider, { refreshInterval: seconds(10) })]);

    await clock.advance(seconds(8.9));
    expect(asked).toHaveLength(1);
    await clock.advance(seconds(0.1));
    expect(asked).toHaveLength(2);
    await manager.close();
  });

  it("never refreshes a secret pinned with Ttl.Forever", async () => {
    const { manager, clock } = managerOf();
    const { provider, asked } = storeOf("v1", "v2");
    await manager.start([bindingOf(provider, { refreshInterval: Ttl.Forever })]);

    await clock.advance(minutes(60 * 24 * 40));

    expect(asked).toHaveLength(1);
    await manager.close();
  });

  it("keeps the still-valid value through a 503, warns without the body, backs off 1 s, 2 s, then recovers", async () => {
    const { manager, clock, warnings } = managerOf();
    const down = new SecretStoreError({
      message: "store answered 503",
      status: 503,
      cause: new Error("BODY-WITH-SECRET-TEXT"),
    });
    const { provider, asked } = storeOf("v1", down, down, "v2");
    const secret = first(
      await manager.start([bindingOf(provider, { refreshInterval: seconds(5) })]),
    );

    await clock.advance(seconds(5));
    expect(secret.reveal()).toBe("v1");
    expect(asked).toHaveLength(2);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.code).toBe("environment.secret-refresh-failed");
    expect(warnings[0]?.message).toBe(
      "apiKey: fake store answered an error for prod/llm (status 503)",
    );

    await clock.advance(seconds(1));
    expect(asked).toHaveLength(3);
    await clock.advance(seconds(1));
    expect(asked).toHaveLength(3);
    await clock.advance(seconds(1));
    expect(asked).toHaveLength(4);
    expect(secret.reveal()).toBe("v2");
    await manager.close();
  });

  it("caps the backoff at 30 s", async () => {
    const { manager, clock } = managerOf();
    const down = new Error("down");
    const { provider, asked } = storeOf("v1", down);
    await manager.start([bindingOf(provider, { refreshInterval: seconds(1) })]);

    await clock.advance(seconds(1));
    for (const wait of [1, 2, 4, 8, 16, 30, 30]) {
      const before = asked.length;
      await clock.advance(seconds(wait - 0.5));
      expect(asked).toHaveLength(before);
      await clock.advance(seconds(0.5));
      expect(asked).toHaveLength(before + 1);
    }
    await manager.close();
  });
});

describe("#1619: secretInvalidate", () => {
  it("refreshes at once, and twenty refusals in flight make one fetch", async () => {
    const { manager } = managerOf();
    const { provider, asked } = storeOf("v1", "v2");
    const secret = first(
      await manager.start([bindingOf(provider, { refreshInterval: minutes(15) })]),
    );

    for (let call = 0; call < 20; call += 1) secretInvalidate(secret);
    await settled();

    expect(asked).toHaveLength(2);
    expect(secret.reveal()).toBe("v2");
    await manager.close();
  });

  it("keeps serving the refused value while the refresh fails once, then gives a typed error — never a retry loop", async () => {
    const { manager, clock } = managerOf();
    const { provider, asked } = storeOf("v1", new Error("down"));
    const secret = first(
      await manager.start([bindingOf(provider, { refreshInterval: minutes(15) })]),
    );

    secretInvalidate(secret);
    await settled();

    const failure = (() => {
      try {
        return secret.reveal();
      } catch (error) {
        return error;
      }
    })();
    expect(failure).toBeInstanceOf(SecretUnavailableError);
    expect((failure as Error).message).toBe(
      "apiKey: fake store answered an error for prod/llm, and the secret it holds was refused",
    );
    // the backoff runs the retries: one after 1 s, not a loop
    expect(asked).toHaveLength(2);
    await clock.advance(seconds(1));
    expect(asked).toHaveLength(3);
    await manager.close();
  });

  it("serves the refused value on when the store still holds it, and goes back to the schedule", async () => {
    const { manager, clock } = managerOf();
    const { provider, asked } = storeOf("v1");
    const secret = first(
      await manager.start([bindingOf(provider, { refreshInterval: minutes(15) })]),
    );

    secretInvalidate(secret);
    await settled();

    expect(secret.reveal()).toBe("v1");
    await clock.advance(minutes(15));
    expect(asked).toHaveLength(3);
    await manager.close();
  });

  it("does nothing for a secret it does not hold", () => {
    expect(() => {
      secretInvalidate({} as never);
    }).not.toThrow();
  });
});

describe("#1619: close", () => {
  it("aborts a fetch in flight and leaves no timer: the clock moving asks nothing more", async () => {
    const { manager, clock } = managerOf();
    let release: (lease: SecretValueLease) => void = () => undefined;
    let signal: AbortSignal | undefined;
    let calls = 0;
    const provider: SecretSourceProvider = {
      kind: "slow",
      describes: "slow store",
      resolve: (_target, context) => {
        calls += 1;
        signal = context.signal;
        if (calls === 1) return Promise.resolve({ value: "v1" });
        return new Promise((resolve) => {
          release = resolve;
        });
      },
    };
    await manager.start([bindingOf(provider, { refreshInterval: seconds(5) })]);
    await clock.advance(seconds(5));
    expect(calls).toBe(2);

    const closed = manager.close();
    expect(signal?.aborted).toBe(true);
    release({ value: "late" });
    await closed;
    await clock.advance(minutes(60));

    expect(calls).toBe(2);
  });

  it("is safe to call twice", async () => {
    const { manager } = managerOf();
    await manager.start([bindingOf(storeOf("v1").provider)]);
    await manager.close();
    await expect(manager.close()).resolves.toBeUndefined();
  });

  it("does not let a late answer replace a value once closed", async () => {
    const { manager, clock } = managerOf();
    let release: (lease: SecretValueLease) => void = () => undefined;
    let calls = 0;
    const provider: SecretSourceProvider = {
      kind: "slow",
      describes: "slow store",
      resolve: () => {
        calls += 1;
        if (calls === 1) return Promise.resolve({ value: "v1" });
        return new Promise((resolve) => {
          release = resolve;
        });
      },
    };
    const secret = first(
      await manager.start([bindingOf(provider, { refreshInterval: seconds(5) })]),
    );
    await clock.advance(seconds(5));

    const closed = manager.close();
    release({ value: "late" });
    await closed;

    expect(secret.reveal()).toBe("v1");
  });
});

describe("#1619: a refusal names the value it was refused", () => {
  it("is ignored when the secret has moved on: a stale 401 poisons nothing and asks nothing", async () => {
    const { manager, clock } = managerOf();
    const { provider, asked } = storeOf("v1", "v2", new Error("down"));
    const secret = first(
      await manager.start([bindingOf(provider, { refreshInterval: seconds(5) })]),
    );
    await clock.advance(seconds(5));
    expect(secret.reveal()).toBe("v2");

    secretInvalidate(secret, "v1");
    await settled();

    expect(asked).toHaveLength(2);
    expect(secret.reveal()).toBe("v2");
    await manager.close();
  });

  it("does not join a fetch in flight, which may hold the refused value: another follows it", async () => {
    const { manager, clock } = managerOf();
    const waiting: ((lease: SecretValueLease) => void)[] = [];
    let calls = 0;
    const provider: SecretSourceProvider = {
      kind: "slow",
      describes: "slow store",
      resolve: () => {
        calls += 1;
        if (calls === 1) return Promise.resolve({ value: "v1" });
        return new Promise((resolve) => waiting.push(resolve));
      },
    };
    const secret = first(
      await manager.start([bindingOf(provider, { refreshInterval: seconds(5) })]),
    );
    await clock.advance(seconds(5));
    expect(calls).toBe(2);

    secretInvalidate(secret, "v1");
    waiting[0]?.({ value: "v1" });
    await settled();
    expect(calls).toBe(3);
    waiting[1]?.({ value: "v2" });
    await settled();

    expect(secret.reveal()).toBe("v2");
    await manager.close();
  });

  it("asks the store at most once a second for refusals, and less often while it gives the refused value", async () => {
    const { manager, clock } = managerOf();
    const { provider, asked } = storeOf("v1");
    const secret = first(
      await manager.start([bindingOf(provider, { refreshInterval: minutes(15) })]),
    );

    for (let call = 0; call < 50; call += 1) {
      secretInvalidate(secret, "v1");
      await settled();
    }
    expect(asked).toHaveLength(2);

    // the store gave the refused value again: the gap doubled, 1 s to 2 s to 4 s
    const steps: [number, number][] = [
      [1, 2],
      [1, 3],
      [2, 3],
      [2, 4],
    ];
    for (const [wait, total] of steps) {
      await clock.advance(seconds(wait));
      secretInvalidate(secret, "v1");
      await settled();
      expect(asked).toHaveLength(total);
    }
    await manager.close();
  });

  it("does nothing after close", async () => {
    const { manager } = managerOf();
    const { provider, asked } = storeOf("v1");
    const secret = first(await manager.start([bindingOf(provider)]));
    await manager.close();

    secretInvalidate(secret, "v1");
    await settled();

    expect(asked).toHaveLength(1);
  });
});

describe("#1619: what a pinned secret is", () => {
  it("is asked once even when its lease names a ttl", async () => {
    const { manager, clock } = managerOf();
    const { provider, asked } = storeOf({ value: "v1", ttl: seconds(10) });
    await manager.start([bindingOf(provider, { refreshInterval: Ttl.Forever })]);

    await clock.advance(minutes(10));

    expect(asked).toHaveLength(1);
    await manager.close();
  });

  it("never shares a fetch with a key of the same secret that rotates: the pinned one keeps its value", async () => {
    const { manager, clock } = managerOf();
    let version = 0;
    const provider: SecretSourceProvider = {
      kind: "fake",
      describes: "fake store",
      resolve: () => {
        version += 1;
        return Promise.resolve({
          value: JSON.stringify({ seal: `s${String(version)}`, api: `a${String(version)}` }),
        });
      },
    };
    const held = await manager.start([
      bindingOf(provider, { key: "seal", jsonKey: "seal", refreshInterval: Ttl.Forever }),
      bindingOf(provider, { key: "api", jsonKey: "api", refreshInterval: seconds(5) }),
    ]);
    const [seal, api] = [...held.values()];

    await clock.advance(seconds(5));

    expect(seal?.reveal()).toBe("s1");
    expect(api?.reveal()).toBe("a3");
    await manager.close();
  });

  it("a lease ttl that is zero, negative or not a number asks for no refresh and no hot loop", async () => {
    for (const ttl of [0, -5, Number.NaN]) {
      const { manager, clock } = managerOf();
      const { provider, asked } = storeOf({ value: "v1", ttl: ttl as never });
      await manager.start([bindingOf(provider, { refreshInterval: seconds(10) })]);

      await clock.advance(seconds(9));
      expect(asked).toHaveLength(1);
      await clock.advance(seconds(1));
      expect(asked).toHaveLength(2);
      await manager.close();
    }
  });

  it("a tiny ttl is never asked sooner than a second", async () => {
    const { manager, clock } = managerOf();
    const { provider, asked } = storeOf({ value: "v1", ttl: seconds(0.001) });
    await manager.start([bindingOf(provider, { refreshInterval: minutes(1) })]);

    await clock.advance(seconds(0.9));
    expect(asked).toHaveLength(1);
    await manager.close();
  });

  it("is told the exact version id the binding names", async () => {
    const { manager } = managerOf();
    const seen: (string | undefined)[] = [];
    const provider: SecretSourceProvider = {
      kind: "fake",
      describes: "fake store",
      resolve: (target) => {
        seen.push(target.versionId, target.version);
        return Promise.resolve({ value: "v" });
      },
    };
    await manager.start([bindingOf(provider, { versionId: "abc-123" })]);
    expect(seen).toEqual(["abc-123", undefined]);
    await manager.close();
  });
});

describe("#1619: what a failed refresh says", () => {
  it("quotes nothing of a custom store's error, even one of the framework's own family", async () => {
    const { manager, clock, warnings } = managerOf();
    const { provider } = storeOf(
      "v1",
      new ConfigError.Environment({
        envCode: "environment.invalid-value",
        message: "the store said VALUE-123",
      }),
    );
    await manager.start([bindingOf(provider, { refreshInterval: seconds(5) })]);

    await clock.advance(seconds(5));

    expect(warnings.map((one) => one.message)).toEqual([
      "apiKey: fake store answered an error for prod/llm",
    ]);
    await manager.close();
  });
});

describe("#1619: what a failed start says", () => {
  it("adds the reason of a store that never answered: its own message, which holds no value", async () => {
    const { manager } = managerOf();
    const { provider } = storeOf(
      ownStoreError({ message: "Vault did not answer within 10000 ms" }),
    );
    const failure = await manager.start([bindingOf(provider)]).catch((error: unknown) => error);
    expect((failure as Error).message).toBe(
      "[environment.secret-fetch-failed] apiKey: fake store answered an error for prod/llm (Vault did not answer within 10000 ms)",
    );
  });

  it("says nothing of a store of your own, whose message may quote what it was answered", async () => {
    const { manager } = managerOf();
    const { provider } = storeOf(new SecretStoreError({ message: "it answered VALUE-123" }));
    const failure = await manager.start([bindingOf(provider)]).catch((error: unknown) => error);
    expect((failure as Error).message).toBe(
      "[environment.secret-fetch-failed] apiKey: fake store answered an error for prod/llm",
    );
  });

  it("says the status of one that answered, and nothing of a custom store's own error", async () => {
    const { manager } = managerOf();
    const { provider } = storeOf(
      new SecretStoreError({ message: "Vault answered 503", status: 503 }),
    );
    const failure = await manager.start([bindingOf(provider)]).catch((error: unknown) => error);
    expect((failure as Error).message).toBe(
      "[environment.secret-fetch-failed] apiKey: fake store answered an error for prod/llm (status 503)",
    );
  });
});

describe("#1619: a refusal while the store is failing", () => {
  it.each([["doubted", secretDoubted] as const, ["refused", secretInvalidate] as const])(
    "a value %s again and again is asked for at the pace of the backoff, not of the refusals",
    async (_what, say) => {
      const { provider, asked } = storeOf("v", new Error("down"));
      const { clock, manager } = managerOf();
      const secret = first(await manager.start([bindingOf(provider)]));
      for (let second = 0; second < 120; second += 1) {
        say(secret, "v");
        await settled();
        await clock.advance(seconds(1));
        await settled();
      }
      // the start, the refusal's own, then after 1, 2, 4, 8, 16, 30 and 30 seconds
      expect(asked.length).toBeLessThanOrEqual(10);
      expect(asked.length).toBeGreaterThanOrEqual(8);
      await manager.close();
    },
  );

  it("one that came during the fetch that failed waits for the backoff too, and is not lost", async () => {
    let fail: (() => void) | undefined;
    let asked = 0;
    const provider: SecretSourceProvider = {
      kind: "fake",
      describes: "fake store",
      resolve: () => {
        asked += 1;
        if (asked === 2)
          return new Promise((_resolve, reject) => {
            fail = () => {
              reject(new Error("down"));
            };
          });
        return Promise.resolve({ value: asked === 1 ? "v1" : "v2" });
      },
    };
    const { clock, manager } = managerOf();
    const secret = first(await manager.start([bindingOf(provider)]));
    secretInvalidate(secret, "v1");
    await clock.advance(seconds(2));
    secretInvalidate(secret, "v1");
    fail?.();
    await settled();
    expect(asked).toBe(2);
    await clock.advance(seconds(1));
    await settled();
    expect(asked).toBe(3);
    expect(secret.reveal()).toBe("v2");
    await manager.close();
  });
});

describe("#1619: a key stored data is sealed under", () => {
  it("keeps the value of the start when a neighbour of its fetch is renewed", async () => {
    const { provider } = storeOf(
      JSON.stringify({ pii: "SEAL-1", llm: "K-1" }),
      JSON.stringify({ pii: "SEAL-2", llm: "K-2" }),
    );
    const { manager } = managerOf();
    const pii = bindingOf(provider, { key: "pii", jsonKey: "pii", isSealing: true });
    const llm = bindingOf(provider, { key: "llm", jsonKey: "llm" });
    const held = await manager.start([pii, llm]);
    const [sealing, key] = [held.get(pii), held.get(llm)];
    if (sealing === undefined || key === undefined) throw new Error("no secret");
    secretInvalidate(key, "K-1");
    await settled();
    expect([sealing.reveal(), key.reveal()]).toEqual(["SEAL-1", "K-2"]);
    await manager.close();
  });
});
