/**
 * #1625 AC4 — what a generated SigV4 client signs with, run: the static keys of the project's environment when they
 * are set, the process's own role (`AwsAuth.iam()`) when they are not, and a refusal by name for half a pair.
 */
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Clock } from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import type { OpenAPIV3 } from "openapi-types";
import { signAwsRequest } from "@agboss/core/cloud";
import { authOf } from "../../src/scaffold/openapi-auth.js";
import { planGenerate } from "../../src/scaffold/generate.js";
import { applyChanges } from "../../src/scaffold/write.js";
import { makeDesk } from "../day2-desk.js";
import { removeRoots } from "../day2-project.js";

const fixtures = new URL("../fixtures/openapi/", import.meta.url).pathname;

interface Client {
  request(request: {
    readonly method: string;
    readonly path: string;
    readonly query?: Readonly<Record<string, string>>;
  }): Promise<unknown>;
}
type ClientClass = new (config: Readonly<Record<string, unknown>>, clock: Clock) => Client;

let GatewayApiService: ClientClass;

beforeAll(async () => {
  const root = await makeDesk("aws-client");
  copyFileSync(join(fixtures, "aws.yaml"), join(root, "aws.yaml"));
  await applyChanges(
    root,
    await planGenerate(
      "openapi",
      "gateway",
      { workflow: "desk-workflow", agent: "billing-agent", url: "aws.yaml" },
      root,
    ),
  );
  const made = (await import(join(root, "src/services/gateway-api.service.ts"))) as {
    readonly GatewayApiService: ClientClass;
  };
  GatewayApiService = made.GatewayApiService;
}, 120_000);

afterAll(() => {
  removeRoots();
});

const secret = (value: string) => ({ reveal: () => value });
const place = {
  gatewayBaseUrl: "https://abc123.execute-api.eu-west-1.amazonaws.com/prod",
  gatewayAwsRegion: "eu-west-1",
  gatewayAwsService: "execute-api",
};

/** Each request the client sent: its URL and headers. */
let sent: {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly redirect?: string;
}[] = [];

beforeEach(() => {
  sent = [];
  vi.stubGlobal("fetch", (url: string, init: Omit<(typeof sent)[number], "url">) => {
    sent.push({ url, headers: init.headers, redirect: init.redirect });
    return Promise.resolve(new Response("[]"));
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const clock = new VirtualClock();
const STATIC = {
  gatewayAwsAccessKeyId: secret("STATICKEY"),
  gatewayAwsSecretAccessKey: secret("static-secret"),
};

const call = (config: Readonly<Record<string, unknown>>): Promise<unknown> =>
  new GatewayApiService({ ...place, ...config }, clock).request({ method: "GET", path: "/items" });

/** The key id each request was signed with, its region and service. */
const signedWith = (): (string | undefined)[] =>
  sent
    .map(({ headers }) => /Credential=([^/]+)\/\d{8}\/(.+?),/u.exec(headers.authorization ?? ""))
    .map((match) => (match === null ? undefined : `${String(match[1])} ${String(match[2])}`));

describe("AC4: what the generated SigV4 client signs with", () => {
  it("AC4: the static keys, with their session token, when the project sets them", async () => {
    vi.stubEnv("AWS_ACCESS_KEY_ID", "PROCESSKEY");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "process-secret");

    await call({
      gatewayAwsAccessKeyId: secret("STATICKEY"),
      gatewayAwsSecretAccessKey: secret("static-secret"),
      gatewayAwsSessionToken: secret("static-token"),
    });

    expect(signedWith()).toEqual(["STATICKEY eu-west-1/execute-api/aws4_request"]);
    expect(sent[0]?.headers["x-amz-security-token"]).toBe("static-token");
    expect(JSON.stringify(sent)).not.toContain("static-secret");
  });

  it("AC4: the process's own credentials when no static key is set", async () => {
    vi.stubEnv("AWS_ACCESS_KEY_ID", "PROCESSKEY");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "process-secret");
    vi.stubEnv("AWS_SESSION_TOKEN", "");

    await call({});

    expect(signedWith()).toEqual(["PROCESSKEY eu-west-1/execute-api/aws4_request"]);
  });

  it.each([
    ["the id", { gatewayAwsAccessKeyId: secret("STATICKEY") }],
    ["the secret", { gatewayAwsSecretAccessKey: secret("static-secret") }],
  ])(
    "AC4: %s alone is refused naming both variables and no value; nothing is sent",
    async (_, config) => {
      const error: unknown = await call(config).catch((thrown: unknown) => thrown);

      expect(error).toBeInstanceOf(Error);
      const { message } = error as Error;
      expect(message).toBe(
        "GATEWAY_AWS_ACCESS_KEY_ID and GATEWAY_AWS_SECRET_ACCESS_KEY are set one without the other",
      );
      expect(sent).toEqual([]);
    },
  );

  it("M4: keys rotated while the client lives sign its next call", async () => {
    let id = "OLDKEY";
    const client = new GatewayApiService(
      {
        ...place,
        gatewayAwsAccessKeyId: { reveal: () => id },
        gatewayAwsSecretAccessKey: { reveal: () => `${id}-secret` },
      },
      clock,
    );

    await client.request({ method: "GET", path: "/items" });
    id = "NEWKEY";
    await client.request({ method: "GET", path: "/items" });

    expect(signedWith()).toEqual([
      "OLDKEY eu-west-1/execute-api/aws4_request",
      "NEWKEY eu-west-1/execute-api/aws4_request",
    ]);
  });

  it("a refusal that quotes the signed request back says what AWS said, without the session token", async () => {
    vi.stubGlobal("fetch", (_url: string, init: { headers: Record<string, string> }) =>
      Promise.resolve(
        new Response(
          `The Canonical String should have been 'x-amz-security-token:${String(init.headers["x-amz-security-token"])}'`,
          { status: 403 },
        ),
      ),
    );

    const refused: unknown = await call({
      ...STATIC,
      gatewayAwsSessionToken: secret("static-token/en+=="),
    }).catch((thrown: unknown) => thrown);

    expect(refused).toBeInstanceOf(Error);
    expect((refused as Error).message).toBe(
      "GET /items answered 403: The Canonical String should have been 'x-amz-security-token:[session token]'",
    );
  });

  it("L1, L5: the signature is dated by the application's Clock, and the signed call follows no redirect", async () => {
    await call(STATIC);

    const day = clock.now().toISOString().slice(0, 10).replaceAll("-", "");
    expect(sent[0]?.headers["x-amz-date"]?.slice(0, 8)).toBe(day);
    expect(sent[0]?.redirect).toBe("error");
  });

  it("L2, L4: a space goes out as it is signed, and a parameter may be called __proto__", async () => {
    const query = Object.fromEntries([
      ["q", "two words+one"],
      ["__proto__", "x"],
    ]);
    await new GatewayApiService({ ...place, ...STATIC }, clock).request({
      method: "GET",
      path: "/items",
      query,
    });

    const { url = "", headers = {} } = sent[0] ?? {};
    expect(url).toMatch(/\?q=two%20words%2Bone&__proto__=x$/u);
    const { authorization } = signAwsRequest(
      {
        method: "GET",
        host: "abc123.execute-api.eu-west-1.amazonaws.com",
        path: "/prod/items",
        query: { ["__proto__"]: ["x"], q: ["two words+one"] },
        headers: {},
        service: "execute-api",
        region: "eu-west-1",
        now: clock.now(),
      },
      { accessKeyId: "STATICKEY", secretAccessKey: "static-secret" },
    );
    expect(headers.authorization).toBe(authorization);
  });
});

describe("L3: two schemes that are one name in the client", () => {
  const document = (schemes: readonly string[]): OpenAPIV3.Document => ({
    openapi: "3.0.3",
    info: { title: "Gateway", version: "1" },
    paths: {},
    security: [Object.fromEntries(schemes.map((scheme) => [scheme, []]))],
    components: {
      securitySchemes: Object.fromEntries(
        schemes.map((scheme) => [
          scheme,
          {
            type: "apiKey" as const,
            name: "Authorization",
            in: "header",
            "x-amazon-apigateway-authtype": "awsSigv4",
          },
        ]),
      ),
    },
  });

  it.each([
    ["one variable", ["a-b", "aB"]],
    ["one method", ["a-b", "AB"]],
  ])("are refused, both named: %s", (_, schemes) => {
    const [first = "", second = ""] = schemes;
    expect(() => authOf(document(schemes), "gateway")).toThrow(
      `the security schemes "${first}" and "${second}" of the document are one name in the generated client`,
    );
  });

  it("distinct ones are kept", () => {
    expect(authOf(document(["a-b", "a-c"]), "gateway").map((one) => one.scheme)).toEqual([
      "a-b",
      "a-c",
    ]);
  });
});
