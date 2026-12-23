/**
 * #1625 AC4 — what a generated SigV4 client signs with, run: the static keys of the project's environment when they
 * are set, the process's own role (`AwsAuth.iam()`) when they are not, and a refusal by name for half a pair.
 */
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { planGenerate } from "../../src/scaffold/generate.js";
import { applyChanges } from "../../src/scaffold/write.js";
import { makeDesk } from "../day2-desk.js";
import { removeRoots } from "../day2-project.js";

const fixtures = new URL("../fixtures/openapi/", import.meta.url).pathname;

interface Client {
  request(request: { readonly method: string; readonly path: string }): Promise<unknown>;
}
type ClientClass = new (config: Readonly<Record<string, unknown>>) => Client;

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
let sent: { readonly url: string; readonly headers: Readonly<Record<string, string>> }[] = [];

beforeEach(() => {
  sent = [];
  vi.stubGlobal("fetch", (url: string, init: { readonly headers: Record<string, string> }) => {
    sent.push({ url, headers: init.headers });
    return Promise.resolve(new Response("[]"));
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const call = (config: Readonly<Record<string, unknown>>): Promise<unknown> =>
  new GatewayApiService({ ...place, ...config }).request({ method: "GET", path: "/items" });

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
});
