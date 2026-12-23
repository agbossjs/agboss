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
import { connectionOf } from "../../src/models/connections.js";
import { OpenAiCompatibleDriver } from "../../src/models/model-drivers.js";
import {
  modelProviderOf,
  type KeptModelProviderOptions,
} from "../../src/models/model-provider.decorator.js";
import { seconds } from "../../src/units/index.js";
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
