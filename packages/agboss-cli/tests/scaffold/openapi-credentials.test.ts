/**
 * #1625 — an API may answer a refused request with the request: whatever scheme a generated client uses, the error it
 * throws, which goes on to the log and to the model, holds none of the call's credentials.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { planGenerate } from "../../src/scaffold/generate.js";
import { applyChanges } from "../../src/scaffold/write.js";
import { makeDesk } from "../day2-desk.js";
import { removeRoots } from "../day2-project.js";

const schemes = {
  bearer: { type: "http", scheme: "bearer" },
  basic: { type: "http", scheme: "basic" },
  inHeader: { type: "apiKey", in: "header", name: "x-api-key" },
  inQuery: { type: "apiKey", in: "query", name: "api_key" },
  oauth: {
    type: "oauth2",
    flows: { clientCredentials: { tokenUrl: "https://auth.example.com/token", scopes: {} } },
  },
  openId: { type: "openIdConnect", openIdConnectUrl: "https://id.example.com/.well-known" },
};
const answer = {
  description: "ok",
  content: { "application/json": { schema: { type: "object" } } },
};
const document = {
  openapi: "3.0.3",
  info: { title: "Gate", version: "1" },
  servers: [{ url: "https://gate.example.com" }],
  security: [{ bearer: [] }],
  paths: Object.fromEntries(
    Object.keys(schemes).map((scheme) => [
      `/${scheme}`,
      {
        get: {
          operationId: `get-${scheme}`,
          summary: `Reads ${scheme}`,
          security: [{ [scheme]: [] }],
          responses: { 200: answer },
        },
      },
    ]),
  ),
  components: { securitySchemes: schemes },
};

interface Client {
  request(request: {
    readonly method: string;
    readonly path: string;
    readonly auth?: readonly string[];
  }): Promise<unknown>;
}
type ClientClass = new (
  config: Readonly<Record<string, unknown>>,
  tokens: object,
  clock: { readonly now: () => Date },
) => Client;
let GateApiService: ClientClass;
const clockAt = (ms: number) => ({ now: () => new Date(ms) });
const CLOCK = clockAt(1_000_000);

beforeAll(async () => {
  const root = await makeDesk("credentials");
  writeFileSync(join(root, "gate.json"), JSON.stringify(document));
  await applyChanges(
    root,
    await planGenerate(
      "openapi",
      "gate",
      { workflow: "desk-workflow", agent: "billing-agent", url: "gate.json" },
      root,
    ),
  );
  ({ GateApiService } = (await import(join(root, "src/services/gate-api.service.ts"))) as {
    readonly GateApiService: ClientClass;
  });
}, 120_000);

afterAll(() => {
  removeRoots();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/** A key as APIs hand them out, with what a URL and JSON write in another way. */
const KEY = 'k3y/with+every"=sign';
const secret = (value: string) => ({ reveal: () => value });
const configOf = (key: string) => ({
  gateBaseUrl: "https://gate.example.com",
  gateBearerApiKey: secret(key),
  gateBasicApiKey: secret(`user:${key}`),
  gateInHeaderApiKey: secret(key),
  gateInQueryApiKey: secret(key),
  gateOauthTokenUrl: "https://auth.example.com/token",
  gateOauthClientId: "desk",
  gateOauthClientSecret: secret(key),
});

interface Sent {
  readonly headers: Record<string, string>;
  readonly body?: unknown;
}

/** The message of the call's error when the API answers with `quote` of the request. */
async function refusalOf(
  scheme: string,
  quote: (url: string, init: Sent) => string,
  key = KEY,
): Promise<string> {
  vi.stubGlobal("fetch", (url: string, init: Sent) =>
    Promise.resolve(
      url.startsWith("https://auth.") && scheme !== "token"
        ? new Response(JSON.stringify({ access_token: key }))
        : new Response(`refused ${quote(url, init)}`, { status: 401 }),
    ),
  );
  const client = new GateApiService(
    configOf(key),
    { getBearerToken: () => Promise.resolve(key) },
    CLOCK,
  );
  const auth = scheme === "token" ? "oauth" : scheme;
  const thrown: unknown = await client
    .request({ method: "GET", path: "/x", auth: [auth] })
    .catch((error: unknown) => error);
  expect(thrown).toBeInstanceOf(Error);
  return (thrown as Error).message;
}

/** Every way the tests know to write the key. */
const forms = [
  KEY,
  encodeURIComponent(KEY),
  encodeURIComponent(KEY).toLowerCase(),
  JSON.stringify(KEY).slice(1, -1),
  btoa(`user:${KEY}`),
];

/** `json` with each unit of the signs `which` finds written as a code. */
const codes = (json: string, which: RegExp, hexOf = (hex: string) => hex): string =>
  json.replace(which, (sign) =>
    sign
      .split("")
      .map((unit) => `\\u${hexOf(unit.charCodeAt(0).toString(16).padStart(4, "0"))}`)
      .join(""),
  );

describe("the error of a refused call holds no credential", () => {
  it.each([...Object.keys(schemes), "token"])("%s", async (scheme) => {
    const quotes: readonly ((url: string, init: Sent) => string)[] = [
      (url) => url,
      (url) => url.toLowerCase(),
      (_, { headers }) => JSON.stringify(headers),
      (_, { headers }) => Object.values(headers).join("\n"),
      (_, { body }) => String(body),
      (_, { headers }) => atob((headers.authorization ?? "").replace(/^Basic |^Bearer .*/u, "")),
    ];
    for (const quote of quotes) {
      const message = await refusalOf(scheme, quote);

      expect(message).toContain("answered 401: refused");
      for (const form of forms) expect(message).not.toContain(form);
    }
  });

  it.each([
    ["PHP, which escapes a slash", (json: string) => json.replaceAll("/", "\\/")],
    ["a writer of ASCII alone", (json: string) => codes(json, /[^ -~]/gu)],
    [
      ".NET, which writes more signs as codes",
      (json: string) =>
        codes(json.replaceAll('\\"', "\\u0022"), /[^ -~]|[+&<>'`]/gu, (hex) => hex.toUpperCase()),
    ],
    ["Go, which writes the signs of HTML as codes", (json: string) => codes(json, /[&<>]/gu)],
    [
      "Go's JSON within its JSON",
      (json: string) => codes(JSON.stringify(codes(json, /[&<>]/gu)), /[&<>]/gu),
    ],
    ["JSON within JSON", (json: string) => JSON.stringify({ request: json })],
    [
      "PHP's JSON within its JSON",
      (json: string) => JSON.stringify(json.replaceAll("/", "\\/")).replaceAll("/", "\\/"),
    ],
  ])("a key in the JSON of %s", async (_, written) => {
    const message = await refusalOf(
      "inHeader",
      (__, { headers }) => written(JSON.stringify(headers)),
      `k/é"\\y+&<>'🔑=`,
    );

    expect(message).toMatch(/x-api-key\\*":\\*"\[credential\]\\*"/u);
  });

  // the limit is the assertion: a pattern that tries every split of the run would not end within it
  it("an answer of nothing but backslashes does not hold the client, also for a key with some", async () => {
    const run = "\\".repeat(200_000);

    const message = await refusalOf("inHeader", () => run, `k${"\\".repeat(12)}y`);

    expect(message).toContain("\\\\");
  }, 5_000);

  it("a token answer that is no JSON is not quoted", async () => {
    vi.stubGlobal("fetch", () => Promise.resolve(new Response(`access_token=${KEY}`)));

    await expect(
      new GateApiService(configOf("s"), {}, CLOCK).request({
        method: "GET",
        path: "/x",
        auth: ["oauth"],
      }),
    ).rejects.toThrow(/^token request answered 200 with a body that is not JSON$/u);
  });

  it("sends redirect: error on the OAuth 2 token request", async () => {
    const seen: RequestInit[] = [];
    vi.stubGlobal("fetch", (url: string, init: RequestInit = {}) => {
      if (url.startsWith("https://auth.")) {
        seen.push(init);
        return Promise.resolve(
          new Response(JSON.stringify({ access_token: "tok", expires_in: 60 })),
        );
      }
      return Promise.resolve(new Response("{}", { status: 200 }));
    });
    const client = new GateApiService(configOf("s"), {}, CLOCK);
    await client.request({ method: "GET", path: "/x", auth: ["oauth"] });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.redirect).toBe("error");
  });

  it("caches and expires the OAuth 2 token using the injected Clock", async () => {
    let nowMs = 1_000_000;
    let tokenCalls = 0;
    vi.stubGlobal("fetch", (url: string) => {
      if (url.startsWith("https://auth.")) {
        tokenCalls += 1;
        return Promise.resolve(
          new Response(
            JSON.stringify({ access_token: `tok-${String(tokenCalls)}`, expires_in: 60 }),
          ),
        );
      }
      return Promise.resolve(new Response("{}", { status: 200 }));
    });
    const client = new GateApiService(configOf("s"), {}, { now: () => new Date(nowMs) });
    await client.request({ method: "GET", path: "/x", auth: ["oauth"] });
    nowMs += 20_000;
    await client.request({ method: "GET", path: "/x", auth: ["oauth"] });
    expect(tokenCalls).toBe(1);
    nowMs += 20_000;
    await client.request({ method: "GET", path: "/x", auth: ["oauth"] });
    expect(tokenCalls).toBe(2);
  });

  it("the rest of the answer stays, also where a credential is a word of the placeholder", async () => {
    const message = await refusalOf("bearer", () => "'key cred' for desk", "cred");

    expect(message).toBe("GET /x answered 401: refused 'key [credential]' for desk");
  });

  it("a key that lies across the cut of a long answer leaves no part of itself", async () => {
    const before = "x".repeat(190 - "refused ".length);
    const message = await refusalOf("bearer", () => `${before}${KEY} and more`);

    expect(message).toBe(`GET /x answered 401: refused ${before}[credential`.slice(0, 21 + 200));
    expect(message).not.toContain(KEY.slice(0, 3));
  });

  it("the cause of an error of fetch holds none either; an error that quotes nothing is the same one", async () => {
    const plain = new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED") });
    const quoting = new TypeError("fetch failed", { cause: new Error(`invalid value ${KEY}`) });
    const thrownFor = (error: Error): Promise<unknown> => {
      vi.stubGlobal("fetch", () => Promise.reject(error));
      return new GateApiService(configOf(KEY), {}, CLOCK)
        .request({ method: "GET", path: "/x", auth: ["bearer"] })
        .catch((thrown: unknown) => thrown);
    };

    expect(await thrownFor(plain)).toBe(plain);
    expect(await thrownFor(quoting)).toMatchObject({
      name: "TypeError",
      message: "fetch failed",
      cause: { message: "invalid value [credential]" },
    });
  });

  it("a key no header can carry is refused by fetch, which quotes it: not here", async () => {
    vi.unstubAllGlobals();
    const client = new GateApiService(configOf("k3y\nbroken"), {}, CLOCK);

    const thrown: unknown = await client
      .request({ method: "GET", path: "/x", auth: ["inHeader"] })
      .catch((error: unknown) => error);

    expect((thrown as Error).message).toContain("invalid header value");
    expect((thrown as Error).message).not.toContain("k3y");
  });

  it("redacts or drops a cause chain 65+ deep and fails closed on throwing getters", async () => {
    const thrownFor = (error: Error): Promise<unknown> => {
      vi.stubGlobal("fetch", () => Promise.reject(error));
      return new GateApiService(configOf(KEY), {}, CLOCK)
        .request({ method: "GET", path: "/x", auth: ["bearer"] })
        .catch((thrown: unknown) => thrown);
    };

    let deep = new Error(`secret ${KEY}`);
    for (let i = 0; i < 65; i += 1) deep = new TypeError("fetch failed", { cause: deep });
    const redacted = await thrownFor(deep);
    expect(JSON.stringify(String(redacted))).not.toContain(KEY);
    let cursor: unknown = redacted;
    let leaked = false;
    const seen = new Set<unknown>();
    while (cursor instanceof Error && !seen.has(cursor)) {
      seen.add(cursor);
      if (cursor.message.includes(KEY)) leaked = true;
      cursor = cursor.cause;
    }
    expect(leaked).toBe(false);

    const badCause = new TypeError("fetch failed");
    Object.defineProperty(badCause, "cause", {
      get() {
        throw new Error(`boom ${KEY}`);
      },
    });
    const outBadCause = await thrownFor(badCause);
    expect(outBadCause instanceof Error ? outBadCause.message : "").not.toContain(KEY);
    expect(
      outBadCause instanceof Error && outBadCause.cause instanceof Error
        ? outBadCause.cause.message
        : "",
    ).not.toContain(KEY);

    const badMsg = new TypeError("fetch failed");
    Object.defineProperty(badMsg, "message", {
      get() {
        throw new Error(`boom ${KEY}`);
      },
    });
    const outBadMsg = await thrownFor(badMsg);
    expect(outBadMsg instanceof Error ? outBadMsg.message : "").not.toContain(KEY);
  });

  it("redacts AggregateError.errors, handles cycles and >64 entries fail-closed, keeps clean ones", async () => {
    const thrownFor = (error: Error): Promise<unknown> => {
      vi.stubGlobal("fetch", () => Promise.reject(error));
      return new GateApiService(configOf(KEY), {}, CLOCK)
        .request({ method: "GET", path: "/x", auth: ["bearer"] })
        .catch((thrown: unknown) => thrown);
    };

    const clean = new AggregateError([new Error("connect ECONNREFUSED")], "all failed");
    expect(await thrownFor(clean)).toBe(clean);

    const nested = new AggregateError(
      [new Error("ok"), new AggregateError([new Error(`secret ${KEY}`)], "inner")],
      "outer",
    );
    const outNested = await thrownFor(nested);
    const collect = (err: unknown, seen = new Set<unknown>()): string[] => {
      if (!(err instanceof Error) || seen.has(err)) return [];
      seen.add(err);
      const more =
        err instanceof AggregateError ? err.errors.flatMap((e: unknown) => collect(e, seen)) : [];
      return [err.message, ...collect(err.cause, seen), ...more];
    };
    for (const msg of collect(outNested)) expect(msg).not.toContain(KEY);

    const cyclic = new AggregateError([new Error(`secret ${KEY}`)], "loop");
    cyclic.errors.push(cyclic);
    for (const msg of collect(await thrownFor(cyclic))) expect(msg).not.toContain(KEY);

    const wide = new AggregateError(
      [...Array.from({ length: 65 }, () => new Error("ok")), new Error(`secret ${KEY}`)],
      "wide",
    );
    for (const msg of collect(await thrownFor(wide))) expect(msg).not.toContain(KEY);
  });
});
