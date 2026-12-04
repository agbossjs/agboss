/**
 * #1356 (files-pii mutation shard): who the redaction model's provider is, as far as the headers, the dialect, the
 * request fields and the two uses decide it — each difference a reason for "not the same", each equal part
 * a reason for "the same", and a use whose provider is unknown on either side the end of it.
 */
import { describe, expect, it } from "vitest";
import type { AgentsConfigOf } from "../../src/config/types.js";
import { env } from "../../src/environments/env-readers.js";
import { secret } from "../../src/environments/secret.js";
import { FileView, RedactionValues } from "../../src/files/model-files.js";
import { isSameProvider, withRedactionValues } from "../../src/files/redaction-values.js";
import { ModelProvider, OpenAiCompatibleDriver, OpenRouterDriver } from "../../src/models/index.js";
import {
  modelProviderOf,
  type ModelProviderType,
} from "../../src/models/model-provider.decorator.js";
import { directoryOf } from "../../src/models/workflow-models.js";
import { ModelKind } from "../../src/models/model-kind.js";
import { registeredOf, type RegisteredModelProvider } from "../../src/models/resolve.js";
import type { ModelUse, ModelUseKey } from "../../src/models/uses.js";
import { seconds, minutes } from "../../src/units/index.js";
import { CircuitBreakerPolicy } from "../../src/models/circuit-breaker-policy.js";

const common = {
  timeout: seconds(5),
  maxStreamDuration: minutes(5),
  circuitBreakerPolicy: CircuitBreakerPolicy.fixed({
    failureThreshold: 5,
    failureWindow: seconds(60),
    openDuration: seconds(30),
  }),
};
const BASE = "https://s.example/v1";
const KEY = secret("KEY_P");
type Settings = Parameters<typeof OpenAiCompatibleDriver>[0];
const providerOf = (name: string, settings: Partial<Settings>): ModelProviderType => {
  @ModelProvider({
    ...common,
    name,
    driver: OpenAiCompatibleDriver({ baseUrl: BASE, apiKey: KEY, ...settings }),
  })
  class Made {}
  return Made;
};
const used = (model: string, type: ModelProviderType) => ({
  provider: registeredOf(type),
  model,
});
const same = (a: ModelProviderType, b: ModelProviderType): boolean =>
  isSameProvider(used("v/a", a), used("v/b", b));

describe("#1356: headers are the same names with the same texts or variables", () => {
  const tenant = (name: string, value: Settings["headers"]) => providerOf(name, { headers: value });

  it("equal headers, of any kind, are the same; a different one is another account", () => {
    const acme = tenant("h-acme", { "x-tenant": "acme" });
    const acme2 = tenant("h-acme-2", { "x-tenant": "acme" });
    const other = tenant("h-other", { "x-tenant": "other" });
    const renamed = tenant("h-renamed", { "x-team": "acme" });
    const two = tenant("h-two", { "x-tenant": "acme", "x-team": "t" });
    const envA = tenant("h-env-a", { "x-tenant": env("TENANT_A") });
    const envA2 = tenant("h-env-a-2", { "x-tenant": env("TENANT_A") });
    const envB = tenant("h-env-b", { "x-tenant": env("TENANT_B") });
    const secretA = tenant("h-secret-a", { "x-tenant": secret("TENANT_A") });
    const secretA2 = tenant("h-secret-a-2", { "x-tenant": secret("TENANT_A") });
    const secretB = tenant("h-secret-b", { "x-tenant": secret("TENANT_B") });

    expect(same(acme, acme2)).toBe(true);
    expect(same(acme, other)).toBe(false);
    expect(same(acme, renamed)).toBe(false);
    expect(same(acme, two)).toBe(false);
    expect(same(two, acme)).toBe(false);
    expect(same(envA, envA2)).toBe(true);
    expect(same(envA, envB)).toBe(false);
    expect(same(secretA, secretA2)).toBe(true);
    expect(same(secretA, secretB)).toBe(false);
    expect(same(acme, envA)).toBe(false);
    expect(same(envA, acme)).toBe(false);
    expect(same(tenant("h-none", undefined), acme)).toBe(false);
    expect(same(envA, tenant("h-env-renamed", { "x-team": env("TENANT_A") }))).toBe(false);
    expect(same(secretA, tenant("h-secret-renamed", { "x-team": secret("TENANT_A") }))).toBe(false);
  });

  it("base URLs: the same text, the same variable, never a text and a variable", () => {
    const text = providerOf("u-text", { baseUrl: BASE });
    const text2 = providerOf("u-text-2", { baseUrl: BASE });
    const elsewhere = providerOf("u-else", { baseUrl: "https://t.example/v1" });
    const proxy = providerOf("u-env", { baseUrl: env("PROXY_URL") });
    const proxy2 = providerOf("u-env-2", { baseUrl: env("PROXY_URL") });
    const proxyB = providerOf("u-env-b", { baseUrl: env("PROXY_B") });

    expect(same(text, text2)).toBe(true);
    expect(same(text, elsewhere)).toBe(false);
    expect(same(proxy, proxy2)).toBe(true);
    expect(same(proxy, proxyB)).toBe(false);
    expect(same(text, proxy)).toBe(false);
    expect(same(proxy, text)).toBe(false);
  });

  it("a text is never the variable of the same name", () => {
    const named = providerOf("n-text", { baseUrl: "PROXY_URL" });
    const variable = providerOf("n-env", { baseUrl: env("PROXY_URL") });

    expect(same(named, variable)).toBe(false);
    expect(same(variable, named)).toBe(false);
  });

  it("a key on one side only, or none on either, is no shared key", () => {
    const keyed = providerOf("k-keyed", {});
    const keyless = providerOf("k-keyless", { apiKey: undefined });

    expect(same(keyed, keyless)).toBe(false);
    expect(same(keyless, keyed)).toBe(false);
    expect(same(keyless, providerOf("k-keyless-2", { apiKey: undefined }))).toBe(false);
  });
});

describe("#1356: a provider that is no driver, on one side only", () => {
  it("is never the same server as a driver's", () => {
    const driverType = providerOf("d-driver", {});
    const driver = registeredOf(driverType);
    const transport: RegisteredModelProvider = {
      ...registeredOf(providerOf("d-other", {})),
      options: (({ driver: _driver, ...rest }) => ({ ...rest, maxStreamDuration: minutes(5) }))(
        modelProviderOf(driverType),
      ),
    };

    expect(
      isSameProvider({ provider: driver, model: "v/a" }, { provider: transport, model: "v/b" }),
    ).toBe(false);
    expect(
      isSameProvider({ provider: transport, model: "v/a" }, { provider: driver, model: "v/b" }),
    ).toBe(false);
  });
});

describe("#1356: the dialect and the request fields are part of the identity", () => {
  it("another dialect on the same server and key is another provider", () => {
    @ModelProvider({
      ...common,
      name: "dialect-router",
      driver: OpenRouterDriver({ baseUrl: BASE, apiKey: KEY }),
    })
    class Router {}

    expect(same(providerOf("dialect-plain", {}), providerOf("dialect-plain-2", {}))).toBe(true);
    expect(same(providerOf("dialect-plain-3", {}), Router)).toBe(false);
  });

  it("fields are equal as data, whatever the order of their keys, and nothing else is plain data", () => {
    const fields = (name: string, requestFields: Record<string, unknown>) =>
      providerOf(name, { requestFields });
    const base = fields("f-base", { a: 1, b: [1, "x", null, true], c: { z: 1, y: { q: 2 } } });

    expect(
      same(
        base,
        fields("f-reordered", { c: { y: { q: 2 }, z: 1 }, b: [1, "x", null, true], a: 1 }),
      ),
    ).toBe(true);
    expect(
      same(base, fields("f-other", { a: 1, b: [1, "x", null, true], c: { z: 1, y: { q: 3 } } })),
    ).toBe(false);
    for (const [index, odd] of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      undefined,
      () => 1,
      new Date(0),
      new Map(),
      Object.create(null),
      Symbol("s"),
      10n,
    ].entries()) {
      const one = fields(`f-odd-${String(index)}`, { odd });
      const two = fields(`f-odd-${String(index)}-2`, { odd });
      expect(same(one, two)).toBe(false);
    }
    const loop: Record<string, unknown> = {};
    loop.loop = loop;
    expect(same(fields("f-loop", loop), fields("f-loop-2", loop))).toBe(false);
    expect(same(fields("f-empty", {}), fields("f-empty-2", {}))).toBe(true);
    expect(
      same(fields("f-keys-1", { a: 1, b: 2, c: 3 }), fields("f-keys-2", { c: 3, a: 1, b: 2 })),
    ).toBe(true);
    expect(same(fields("f-keys-3", { a: 1, b: 2 }), fields("f-keys-4", { a: 1, c: 2 }))).toBe(
      false,
    );
  });
});

describe("#1356: a use whose provider is not known, on either side, is never the same", () => {
  const known = providerOf("known-provider", {});
  const directory = directoryOf([known]);
  const useOf = (key: ModelUseKey, model: string, modelProvider: string): ModelUse => ({
    key,
    model,
    purpose: ModelKind.Chat,
    modelProvider,
  });
  const lookup = (found: ModelUse): RegisteredModelProvider | undefined => {
    const resolution = directory.resolve(found);
    return resolution.kind === "resolved" ? resolution.provider : undefined;
  };
  const config: AgentsConfigOf<string> = {
    defaults: { models: {} },
    agents: {
      "x-agent": {
        model: "m",
        files: { views: [FileView.Redacted], redactionValues: RedactionValues.SameProvider },
      },
    },
  } as never;
  const sends = (agent: ModelUse, redactor: ModelUse): boolean | undefined =>
    (
      withRedactionValues(config, [agent, redactor], lookup).agents["x-agent"]?.files as
        { redactionSendsValues?: boolean } | undefined
    )?.redactionSendsValues;

  it("an agent's or a redactor's own unknown provider ends in false, one known on both sides in true", () => {
    const agent = (provider: string) => useOf("agents.x-agent", "v/a", provider);
    const redactor = (provider: string) => useOf("fileMaskers.x-agent", "v/b", provider);

    expect(sends(agent("known-provider"), redactor("known-provider"))).toBe(true);
    expect(sends(agent("missing-provider"), redactor("known-provider"))).toBe(false);
    expect(sends(agent("known-provider"), redactor("missing-provider"))).toBe(false);
    expect(sends(agent("missing-provider"), redactor("missing-provider"))).toBe(false);
  });
});
