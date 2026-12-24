/**
 * #1619: a provider's key that a cloud store rotates is read again at every request, never kept as the text it had
 * when the application started; a 401 from the provider tells the store's secret it was refused.
 */
import { describe, expect, it } from "vitest";
import { secret } from "../../src/environments/secret.js";
import { processEnvWith } from "../../src/environments/overrides.js";
import {
  SecretRotationManager,
  type SecretSourceProvider,
} from "../../src/environments/secret-runtime.js";
import { FREE_PASS } from "../../src/models/calls/gate-pass.js";
import { connectionOf } from "../../src/models/connections.js";
import { OpenAiCompatibleDriver } from "../../src/models/model-drivers.js";
import {
  modelProviderOf,
  type KeptModelProviderOptions,
} from "../../src/models/model-provider.decorator.js";
import { seconds } from "../../src/units/index.js";
import { ModelFailure } from "../../src/models/model-failure.js";
import { ModelProviderFailureError } from "../../src/models/transport/failure-error.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { StudioProvider } from "./gemini/gemini.fixture.js";

const key = secret("ROTATING_LLM_KEY");
const driver = OpenAiCompatibleDriver({ baseUrl: "http://llm.internal/v1", apiKey: key });
const kept = { ...modelProviderOf(StudioProvider), driver } as KeptModelProviderOptions;

/** A store whose one secret is what the test sets. */
function storeOf(initial: string) {
  const state = { value: initial, asked: 0 };
  const provider: SecretSourceProvider = {
    kind: "fake",
    describes: "fake store",
    resolve: () => {
      state.asked += 1;
      return Promise.resolve({ value: state.value });
    },
  };
  return { state, provider };
}

async function connectionOver(answer: (call: number) => number) {
  const { state, provider } = storeOf("k1");
  const clock = new VirtualClock();
  const manager = new SecretRotationManager({
    clock,
    fetch,
    random: () => 1,
  });
  const held = await manager.start([
    { key: "apiKey", provider, secretId: "llm", refreshInterval: seconds(5) },
  ]);
  const live = [...held.values()][0];
  const seen: (string | null)[] = [];
  let call = 0;
  const connection = connectionOf(kept, {
    env: processEnvWith({}, [], new Map([[key, live]])),
    requireKeys: true,
    send: (_input, init) => {
      seen.push(new Headers(init?.headers).get("x-probe"));
      call += 1;
      return Promise.resolve(new Response("{}", { status: answer(call) }));
    },
  });
  return { state, manager, connection, seen, clock };
}

describe("#1619: a provider's key is live", () => {
  it("reads the key at every access: after a rotation the next call sends the new one", async () => {
    const { state, manager, connection, clock } = await connectionOver(() => 200);
    expect(connection.apiKey).toBe("k1");

    state.value = "k2";
    await clock.advance(seconds(5));

    expect(connection.apiKey).toBe("k2");
    await manager.close();
  });

  it("a 401 refreshes the secret once and the next access reads the rotated key", async () => {
    const { state, manager, connection } = await connectionOver((call) => (call === 1 ? 401 : 200));
    state.value = "k2";

    const response = await connection.fetch("http://llm.internal/v1/chat", { method: "POST" });
    for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();

    expect(response.status).toBe(401);
    expect(state.asked).toBe(2);
    expect(connection.apiKey).toBe("k2");
    await manager.close();
  });

  it("a response that is no 401 asks the store nothing", async () => {
    const { state, manager, connection } = await connectionOver(() => 500);
    await connection.fetch("http://llm.internal/v1/chat", { method: "POST" });
    expect(state.asked).toBe(1);
    await manager.close();
  });

  it("a key that is no rotating secret is as before: its text, and a 401 touches nothing", async () => {
    const plain = connectionOf(kept, {
      env: { ROTATING_LLM_KEY: "static" },
      requireKeys: true,
      send: () => Promise.resolve(new Response("{}", { status: 401 })),
    });
    expect(plain.apiKey).toBe("static");
    await expect(
      plain.fetch("http://llm.internal/v1/chat", { method: "POST" }),
    ).resolves.toBeInstanceOf(Response);
  });

  it("a key that is not set still fails the start when keys are required, naming the variable", () => {
    expect(() => connectionOf(kept, { env: {}, requireKeys: true })).toThrow("ROTATING_LLM_KEY");
  });
});

describe("#1619: everything a driver holds of a store is live", () => {
  const teamKey = secret("ROTATING_TEAM_KEY");
  const withHeader = OpenAiCompatibleDriver({
    baseUrl: "http://llm.internal/v1",
    apiKey: key,
    headers: { "x-team-key": teamKey },
  });
  const keptWithHeader = {
    ...modelProviderOf(StudioProvider),
    driver: withHeader,
  } as KeptModelProviderOptions;

  async function overBoth(status: () => number) {
    const clock = new VirtualClock();
    const manager = new SecretRotationManager({ clock, fetch, random: () => 1 });
    const key1 = storeOf("k1");
    const team = storeOf("t1");
    const held = await manager.start([
      { key: "apiKey", provider: key1.provider, secretId: "llm", refreshInterval: seconds(5) },
      { key: "team", provider: team.provider, secretId: "team", refreshInterval: seconds(5) },
    ]);
    const [liveKey, liveTeam] = [...held.values()];
    const connection = connectionOf(keptWithHeader, {
      env: processEnvWith(
        {},
        [],
        new Map([
          [key, liveKey],
          [teamKey, liveTeam],
        ]),
      ),
      requireKeys: true,
      send: () => Promise.resolve(new Response("{}", { status: status() })),
    });
    return { clock, manager, connection, key1, team };
  }

  it("a header secret rotates too: the next call sends the new one", async () => {
    const { clock, manager, connection, team } = await overBoth(() => 200);
    expect(connection.headers?.["x-team-key"]).toBe("t1");

    team.state.value = "t2";
    await clock.advance(seconds(5));

    expect(connection.headers?.["x-team-key"]).toBe("t2");
    await manager.close();
  });

  it("a 401 tells every secret the request carried: each is fetched again", async () => {
    const { manager, connection, key1, team } = await overBoth(() => 401);
    key1.state.value = "k2";
    team.state.value = "t2";

    await connection.fetch("http://llm.internal/v1/chat", { method: "POST" });
    for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();

    expect(key1.state.asked).toBe(2);
    expect(team.state.asked).toBe(2);
    expect(connection.apiKey).toBe("k2");
    expect(connection.headers?.["x-team-key"]).toBe("t2");
    await manager.close();
  });
});

describe("#1619: which secrets a refusal names", () => {
  it("the ones the call was made with, not the ones of when it went out: a wait in the queue refuses no new key", async () => {
    const refused: string[] = [];
    let value = "k1";
    let release = (): void => undefined;
    const room = new Promise<void>((resolve) => {
      release = resolve;
    });
    const provider: SecretSourceProvider = {
      kind: "fake",
      describes: "fake store",
      resolve: () => {
        refused.push(value);
        return Promise.resolve({ value });
      },
    };
    const clock = new VirtualClock();
    const manager = new SecretRotationManager({ clock, fetch, random: () => 1 });
    const held = await manager.start([
      { key: "apiKey", provider, secretId: "llm", refreshInterval: seconds(5) },
    ]);
    const connection = connectionOf(kept, {
      env: processEnvWith({}, [], new Map([[key, [...held.values()][0]]])),
      requireKeys: true,
      calls: {
        gateOf: () => ({ enter: () => room.then(() => FREE_PASS) }),
      } as never,
      send: () => Promise.resolve(new Response("{}", { status: 401 })),
    });

    const call = connection.fetch("http://llm.internal/v1/chat", { method: "POST" });
    value = "k2";
    await clock.advance(seconds(5));
    expect(refused).toEqual(["k1", "k2"]);
    release();
    await call;
    for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();

    expect(refused).toEqual(["k1", "k2"]);
    await manager.close();
  });

  it.each([
    ["UnrecognizedClientException:http://internal.amazon.com/coral/", 2],
    ["InvalidSignatureException", 2],
    ["AccessDeniedException", 1],
    [undefined, 1],
  ])("a 403 of the type %s asks the store %i time(s) in all", async (type, asked) => {
    const clock = new VirtualClock();
    const manager = new SecretRotationManager({ clock, fetch, random: () => 1 });
    const { state, provider } = storeOf("k1");
    const held = await manager.start([{ key: "apiKey", provider, secretId: "llm" }]);
    const connection = connectionOf(kept, {
      env: processEnvWith({}, [], new Map([[key, [...held.values()][0]]])),
      requireKeys: true,
      send: () =>
        Promise.resolve(
          new Response("{}", {
            status: 403,
            headers: type === undefined ? {} : { "x-amzn-errortype": type },
          }),
        ),
    });

    await connection.fetch("http://llm.internal/v1/chat", { method: "POST" });
    for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();

    expect(state.asked).toBe(asked);
    await manager.close();
  });
});

describe("#1619: a rotating key that cannot be renewed is the provider's failure", () => {
  it("reading a refused key the store cannot replace throws ModelProviderFailureError, the cause value-free", async () => {
    const clock = new VirtualClock();
    const manager = new SecretRotationManager({ clock, fetch, random: () => 1 });
    let isDown = false;
    const provider: SecretSourceProvider = {
      kind: "fake",
      describes: "fake store",
      resolve: () =>
        isDown ? Promise.reject(new Error("down")) : Promise.resolve({ value: "k1" }),
    };
    const held = await manager.start([{ key: "apiKey", provider, secretId: "llm" }]);
    const live = [...held.values()][0];
    const connection = connectionOf(kept, {
      env: processEnvWith({}, [], new Map([[key, live]])),
      requireKeys: true,
      send: () => Promise.resolve(new Response("{}", { status: 401 })),
    });
    isDown = true;

    await connection.fetch("http://llm.internal/v1/chat", {
      method: "POST",
      headers: { authorization: "Bearer k1" },
    });
    for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();

    const failure = (() => {
      try {
        return connection.apiKey;
      } catch (error) {
        return error;
      }
    })();
    expect(failure).toBeInstanceOf(ModelProviderFailureError);
    expect((failure as ModelProviderFailureError).failure).toBe(ModelFailure.NetworkError);
    expect(JSON.stringify((failure as Error).cause)).not.toContain("k1");
    await manager.close();
  });
});
