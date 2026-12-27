/**
 * #1518: the two driver factories — what they keep, what they show (the project and the region, never the
 * key), what they read at start, and the model check that fails on a key that cannot sign.
 */
import { describe, expect, it } from "vitest";
import { recordedOptionsOf } from "../../../src/components/option-keys.js";
import { env } from "../../../src/environments/env-readers.js";
import { secret } from "../../../src/environments/secret.js";
import { checkModelUses } from "../../../src/models/check.js";
import { connectionOf } from "../../../src/models/connections.js";
import { vertexEndpointOf } from "../../../src/models/gemini/gemini-drivers.js";
import { ModelKind } from "../../../src/models/model-kind.js";
import { GeminiDriver, VertexGeminiDriver } from "../../../src/models/model-drivers.js";
import { driverHandlerOf, isModelDriver } from "../../../src/models/model-driver.js";
import {
  modelProviderOf,
  type KeptModelProviderOptions,
} from "../../../src/models/model-provider.decorator.js";
import type { ChatModelDriver } from "../../../src/models/model-driver.js";
import { ModelProviderDirectory } from "../../../src/models/resolve.js";
import { modelUsesOf } from "../../../src/models/uses.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import {
  ENV,
  StudioProvider,
  VertexProvider,
  serviceAccountJson,
  PRIVATE_PEM,
} from "./gemini.fixture.js";
import { scripted } from "./gemini.fixture.js";

describe("#1518: GeminiDriver", () => {
  it("is a chat driver of the gemini dialect that points at AI Studio, and shows no key", () => {
    const driver = GeminiDriver({ apiKey: secret("GEMINI_API_KEY") });

    expect(isModelDriver(driver)).toBe(true);
    expect(driver).toMatchObject({ kind: ModelKind.Chat, dialect: "gemini", requestFields: {} });
    expect(driver.describes).toBe("gemini https://generativelanguage.googleapis.com/v1beta");
    expect(driver.settings.baseUrl).toBe("https://generativelanguage.googleapis.com/v1beta");
    expect(JSON.stringify(driver.settings)).not.toContain("studio-key-123");
  });

  it("takes a proxy's base URL (a text or an env) and headers; an unset header option is left out", () => {
    const proxied = GeminiDriver({
      apiKey: secret("K"),
      baseUrl: env("GEMINI_BASE_URL"),
      headers: { "x-team": "payments" },
    });

    expect(proxied.describes).toBe("gemini $GEMINI_BASE_URL");
    expect(proxied.settings.headers).toEqual({ "x-team": "payments" });
    expect(Object.keys(GeminiDriver({ apiKey: secret("K") }).settings)).toEqual([
      "baseUrl",
      "apiKey",
    ]);
  });

  it("a key it does not take is recorded for [decorator.unknown-option]", () => {
    const driver = GeminiDriver({ apiKey: secret("K"), baseURL: "x" } as never);

    expect(recordedOptionsOf(driver)[0]).toMatchObject({
      decorator: "GeminiDriver",
      unknown: [{ key: "baseURL" }],
    });
    expect(recordedOptionsOf(GeminiDriver({ apiKey: secret("K") }))[0]?.unknown).toEqual([]);
  });
});

/** The provider of the fixture with another driver. */
const kept = (driver: ChatModelDriver): KeptModelProviderOptions =>
  ({ ...modelProviderOf(VertexProvider), driver }) as KeptModelProviderOptions;

describe("#1518: VertexGeminiDriver", () => {
  const driver = VertexGeminiDriver({
    project: env("GCP_PROJECT"),
    location: "europe-west4",
    credentials: secret("VERTEX_CREDENTIALS"),
    headers: { "x-team": "payments" },
  });

  it("describes its project and its region, never its key", () => {
    expect(driver).toMatchObject({ kind: ModelKind.Chat, dialect: "vertex-gemini" });
    expect(driver.describes).toBe("vertex-gemini $GCP_PROJECT/europe-west4");
    expect(JSON.stringify(driver)).not.toContain(PRIVATE_PEM.slice(30, 60));
  });

  it("reads its project and region with the connection, and derives its endpoint from them", () => {
    const clock = new VirtualClock();
    const connection = connectionOf(kept(driver), {
      env: { GCP_PROJECT: "billing-1", VERTEX_CREDENTIALS: serviceAccountJson() },
      requireKeys: true,
      clock,
    });

    expect(connection.baseUrl).toBe(
      "https://europe-west4-aiplatform.googleapis.com/v1/projects/billing-1/locations/europe-west4/publishers/google",
    );
    expect(connection.parameters).toEqual({ project: "billing-1", location: "europe-west4" });
    expect(connection.clock).toBe(clock);
    expect(connection.apiKey).toBe(serviceAccountJson());
  });

  it("a variable that is not set is named, never a value", () => {
    expect(() => connectionOf(kept(driver), { env: {}, requireKeys: false })).toThrow(
      "GCP_PROJECT",
    );
  });

  it("two drivers of other projects are told apart", () => {
    const other = VertexGeminiDriver({
      project: "p2",
      location: "global",
      credentials: secret("C"),
    });

    expect(other.settings.baseUrl).toBe("vertex-ai://p2/global");
    expect(other.settings.parameters).toEqual({ project: "p2", location: "global" });
    expect(other.settings.baseUrl).not.toBe(driver.settings.baseUrl);
  });

  it("a tokenUrl is kept among the parameters and nothing else is", () => {
    const own = VertexGeminiDriver({
      project: "p",
      location: "global",
      credentials: secret("C"),
      tokenUrl: env("TOKEN_URL"),
    });

    expect(own.settings.parameters).toMatchObject({ tokenUrl: { variable: "TOKEN_URL" } });
    expect(Object.keys(own.settings)).toEqual(["baseUrl", "apiKey", "parameters"]);
    expect(Object.keys(driver.settings.parameters ?? {})).toEqual(["project", "location"]);
  });

  it("omits apiKey from settings when using workload identity", () => {
    const workload = VertexGeminiDriver({ project: "p", location: "global" });

    expect(Object.hasOwn(workload.settings, "apiKey")).toBe(false);
  });

  it("a key it does not take is recorded for [decorator.unknown-option]", () => {
    const stray = VertexGeminiDriver({
      project: "p",
      location: "l",
      credentials: secret("C"),
      apiKey: secret("K"),
    } as never);

    expect(recordedOptionsOf(stray)[0]).toMatchObject({
      decorator: "VertexGeminiDriver",
      unknown: [{ key: "apiKey" }],
    });
  });

  it("the endpoint is regional, or global; a project or a region that would change the URL is refused", () => {
    expect(vertexEndpointOf({ project: "p-1", location: "us-central1" })).toBe(
      "https://us-central1-aiplatform.googleapis.com/v1/projects/p-1/locations/us-central1/publishers/google",
    );
    expect(vertexEndpointOf({ project: "p-1", location: "global" })).toBe(
      "https://aiplatform.googleapis.com/v1/projects/p-1/locations/global/publishers/google",
    );
    for (const bad of [
      { project: "p/../x", location: "global" },
      { project: "p", location: "x.evil.com/" },
      { project: "", location: "global" },
      { project: "p", location: "a b" },
      { project: "p?x=1", location: "global" },
      { project: "p" },
    ])
      expect(() => vertexEndpointOf(bad as never)).toThrow("is not a plain identifier");
  });
});

describe("#1518: the model check reads what the models of the name are, and fails a key that cannot sign", () => {
  const use = (model: string, modelProvider: string) =>
    modelUsesOf(
      {
        name: "c",
        version: "1",
        defaults: { models: { temperature: 0, maxTokens: 100 } },
        agents: { scout: { model, modelProvider, tools: [] } },
      } as never,
      [],
    );

  const check = (
    provider: typeof StudioProvider,
    model: string,
    name: string,
    env: NodeJS.ProcessEnv,
  ) =>
    checkModelUses(use(model, name), ModelProviderDirectory.of([provider]), {
      env,
      send: scripted([]).fetch,
    });

  it("a Gemini chat model is known, with no request sent", async () => {
    const stub = scripted([]);

    const problems = await checkModelUses(
      use("gemini-2.5-flash", "studio-provider"),
      ModelProviderDirectory.of([StudioProvider]),
      {
        env: ENV,
        send: stub.fetch,
      },
    );

    expect(problems.map((problem) => problem.code)).not.toContain("model.unknown-model");
    expect(stub.seen).toHaveLength(0);
  });

  it("a model that is no Gemini chat model is model.unknown-model", async () => {
    expect(
      (await check(StudioProvider, "gpt-5", "studio-provider", ENV)).map((problem) => problem.code),
    ).toContain("model.unknown-model");
  });

  it("a Vertex key that is no key fails the check, naming the field and none of the secret", async () => {
    const broken = JSON.stringify({ client_email: "a@b.c", private_key: "SECRET-PEM-TEXT" });

    const error = await check(VertexProvider, "gemini-2.5-flash", "vertex-provider", {
      VERTEX_CREDENTIALS: broken,
    }).catch((thrown: unknown) => thrown);

    expect((error as Error).message).toContain("private_key is not a PEM private key");
    expect((error as Error).message).not.toContain("SECRET-PEM-TEXT");
  });

  it("a Vertex key that is good passes, and a key not set at all is the start's own missing-variable, not the check's", async () => {
    expect(await check(VertexProvider, "gemini-2.5-flash", "vertex-provider", ENV)).toEqual(
      expect.not.arrayContaining([expect.objectContaining({ code: "model.unknown-model" })]),
    );
    expect(driverHandlerOf(modelProviderOf(VertexProvider).driver as never)).toBeDefined();
  });
});

describe("#1518: what a driver keeps of its options", () => {
  it("a Vertex driver keeps its headers beside its parameters, and none when it has none", () => {
    const withHeaders = VertexGeminiDriver({
      project: "p",
      location: "global",
      credentials: secret("C"),
      headers: { "x-team": "payments" },
    });
    const without = VertexGeminiDriver({
      project: "p",
      location: "global",
      credentials: secret("C"),
    });

    expect(withHeaders.settings.headers).toEqual({ "x-team": "payments" });
    expect(without.settings).not.toHaveProperty("headers");
  });

  it("an AI Studio driver keeps its headers, and none when it has none", () => {
    const withHeaders = GeminiDriver({ apiKey: secret("K"), headers: { "x-team": "payments" } });

    expect(withHeaders.settings.headers).toEqual({ "x-team": "payments" });
    expect(GeminiDriver({ apiKey: secret("K") }).settings).not.toHaveProperty("headers");
  });

  it("a project or a location that is not there is named", () => {
    expect(() => vertexEndpointOf({ location: "global" })).toThrow(
      "VertexGeminiDriver: project is not a plain identifier",
    );
    expect(() => vertexEndpointOf({ project: "p" })).toThrow(
      "VertexGeminiDriver: location is not a plain identifier",
    );
    expect(() => vertexEndpointOf({ project: "p", location: "bad/loc" })).toThrow(
      "VertexGeminiDriver: location is not a plain identifier",
    );
  });

  it("each driver makes a handler of its own flavour: AI Studio never reads its key as a service account, Vertex does", async () => {
    const studio = driverHandlerOf(GeminiDriver({ apiKey: secret("K") }));
    const vertex = driverHandlerOf(
      VertexGeminiDriver({ project: "p", location: "global", credentials: secret("C") }),
    );
    const connection = {
      provider: "p",
      baseUrl: "https://x.test",
      apiKey: "not json",
      fetch,
    } as never;

    expect(await studio.capabilities?.("gemini-2.5-flash", connection)).toBeDefined();
    await expect(
      Promise.resolve().then(() => vertex.capabilities?.("gemini-2.5-flash", connection)),
    ).rejects.toThrow("the secret is not JSON");
  });
});
