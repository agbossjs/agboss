/**
 * #1625 AC4 — `agboss generate openapi`: `<NAME>_BASE_URL` in `app.env.ts`, a bounded call, per-operation `security`
 * (`security: []`, OAuth 2 client credentials, an OpenID Connect token port), and `--sync`: the operations a changed
 * document added, changed and dropped, with the options a person put on a `@Tool` kept.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agboss } from "../cli/agboss.js";
import { specFromFlags } from "../../src/scaffold/flags.js";
import { planGenerate } from "../../src/scaffold/generate.js";
import type { WorkflowSpec } from "../../src/scaffold/plan.js";
import { planProject } from "../../src/scaffold/project.js";
import { applyChanges } from "../../src/scaffold/write.js";
import { run as runIn, writeTypes } from "./project-checks.js";

const repo = new URL("../../../..", import.meta.url).pathname;
const bin = (path: string): string => join(repo, "node_modules", path);
const tmp = new URL("../../.scaffold-tmp", import.meta.url).pathname;
const project = join(tmp, `sync-${String(process.pid)}`);
const fixtures = new URL("../fixtures/openapi/", import.meta.url).pathname;
const workflow = "zoo-workflow";

const run = (command: string, args: readonly string[], cwd = project) => runIn(command, args, cwd);
const file = (path: string): string => readFileSync(join(project, path), "utf8");

beforeAll(async () => {
  mkdirSync(tmp, { recursive: true });
  const spec = specFromFlags("zoo", {
    yes: true,
    agents: "keeper-agent:Looks after pets,vet-agent:Treats pets",
    mcp: "none",
    rag: "none",
  }) as WorkflowSpec;
  await applyChanges(project, { create: planProject(spec), modify: [] });
  copyFileSync(join(fixtures, "pets.yaml"), join(project, "pets.yaml"));
});

afterAll(() => {
  rmSync(project, { recursive: true, force: true });
});

const generate = async (
  name: string,
  extra: Record<string, string>,
  agent = "keeper-agent",
  target = project,
) =>
  applyChanges(target, await planGenerate("openapi", name, { workflow, agent, ...extra }, target));

/** The project's tsc and its own tests (the generated ones included). */
async function expectGreen(target = project): Promise<void> {
  await writeTypes(target);
  const tsc = await run(bin("typescript/bin/tsc"), ["-p", join(target, "tsconfig.json")], target);
  expect(tsc.out).toBe("");
  const tests = await run(bin("vitest/vitest.mjs"), ["run", "--root", target], target);
  expect(tests.ok, tests.out).toBe(true);
}

/** A fresh isolated project with `secure.yaml` for a standalone OpenAPI auth test. */
async function freshSecureProject(label: string): Promise<string> {
  const dir = join(tmp, `${label}-${String(process.pid)}`);
  rmSync(dir, { recursive: true, force: true });
  const spec = specFromFlags("zoo", {
    yes: true,
    agents: "keeper-agent:Looks after pets,vet-agent:Treats pets",
    mcp: "none",
    rag: "none",
  }) as WorkflowSpec;
  await applyChanges(dir, { create: planProject(spec), modify: [] });
  copyFileSync(join(fixtures, "secure.yaml"), join(dir, "secure.yaml"));
  return dir;
}

describe("AC4: the generated client", () => {
  it("AC4: <NAME>_BASE_URL in app.env.ts and the service, a bounded call, and the provenance line", async () => {
    await generate("pets", { url: "pets.yaml", timeout: "5000" });

    expect(file("src/config/app.env.ts")).toMatch(
      /petsBaseUrl: env\("PETS_BASE_URL", \{ default: "https:\/\/pets\.example\.com\/v1" \}\)/,
    );
    const service = file("src/services/pets-api.service.ts");
    expect(service).toContain("return this.config.petsBaseUrl;");
    expect(service).toContain("AbortSignal.timeout(5000)");
    expect(service).not.toContain("readonly baseUrl =");
    expect(service.split("\n")[0]).toMatch(
      /^\/\/ @agboss-openapi \{"version":1,"source":"pets\.yaml","specSha256":"[0-9a-f]{64}"/,
    );
    await expectGreen();
  }, 600_000);

  it("AC4: per-operation security: a public operation sends no credential, OAuth 2 client credentials fetch a token, the others use the document's", async () => {
    writeFileSync(
      join(project, "secure.yaml"),
      readFileSync(join(fixtures, "secure.yaml"), "utf8"),
    );
    await generate("vault", { url: "secure.yaml" }, "vet-agent");

    const service = file("src/services/vault-api.service.ts");
    expect(service).toContain('schemes.includes("bearerAuth")');
    expect(service).toContain('schemes.includes("clientCredentials")');
    expect(service).toContain('grant_type: "client_credentials"');
    expect(service).toContain("this.clock.now().getTime()");
    expect(service).not.toContain("Date.now()");
    expect(file("src/tools/get-status.tool.ts")).toContain("auth: [],");
    expect(file("src/tools/list-secrets.tool.ts")).toContain('auth: ["bearerAuth"],');
    expect(file("src/tools/list-grants.tool.ts")).toContain('auth: ["clientCredentials"],');
    const env = file("src/config/app.env.ts");
    expect(env).toContain('vaultBearerAuthApiKey: secret("VAULT_BEARER_AUTH_API_KEY")');
    expect(env).toContain(
      'vaultClientCredentialsClientSecret: secret("VAULT_CLIENT_CREDENTIALS_CLIENT_SECRET")',
    );
    expect(env).toContain(
      'vaultClientCredentialsClientId: env("VAULT_CLIENT_CREDENTIALS_CLIENT_ID")',
    );
    expect(env).toContain('"https://auth.example.com/oauth/token"');
    await expectGreen();
  }, 600_000);

  it("AC4: --auth oidc-port: the client asks a token port the project implements; --auth none sends nothing", async () => {
    const none = await planGenerate(
      "openapi",
      "open",
      { workflow, agent: "vet-agent", url: "secure.yaml", auth: "none" },
      project,
    );
    const noneService =
      none.create.find((one) => one.path.endsWith("open-api.service.ts"))?.content ?? "";
    expect(noneService).not.toContain("authorization");

    const dir = await freshSecureProject("oidc");
    try {
      await generate("grid", { url: "secure.yaml", auth: "oidc-port" }, "vet-agent", dir);
      // GridApiTokenPort is the abstract port the project implements and provides to its workflow
      writeFileSync(
        join(dir, "src/services/grid-tokens.service.ts"),
        [
          'import { Injectable } from "@agboss/core";',
          'import { GridApiTokenPort } from "./grid-api.service.js";',
          '@Injectable({ effect: "reads", injectAs: [GridApiTokenPort] })',
          "export class GridTokens extends GridApiTokenPort {",
          "  getBearerToken(): Promise<string> {",
          '    return Promise.resolve("stub-token");',
          "  }",
          "}",
          "",
        ].join("\n"),
      );
      const wfPath = join(dir, "src/workflows/zoo/zoo.workflow.ts");
      const wfText = readFileSync(wfPath, "utf8")
        .replace(
          'import { ApiService } from "../../services/api.service.js";',
          'import { ApiService } from "../../services/api.service.js";\nimport { GridTokens } from "../../services/grid-tokens.service.js";',
        )
        .replace("providers: [ApiService", "providers: [ApiService, GridTokens");
      writeFileSync(wfPath, wfText);
      const vetTestPath = join(dir, "tests/agents/vet/vet.agent.test.ts");
      const vetTest = readFileSync(vetTestPath, "utf8")
        .replace(
          "import { VetAgent } from ",
          'import { GridTokens } from "../../../src/services/grid-tokens.service.js";\nimport { VetAgent } from ',
        )
        .replace("components: [GridApiService]", "components: [GridApiService, GridTokens]");
      writeFileSync(vetTestPath, vetTest);
      const oidcService = readFileSync(join(dir, "src/services/grid-api.service.ts"), "utf8");
      expect(oidcService).toContain("export abstract class GridApiTokenPort");
      expect(oidcService).toContain("await this.tokens.getBearerToken(signal)");
      await expectGreen(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 600_000);
});

describe("AC4: AWS Signature Version 4 (#1625)", () => {
  it("AC4: the document's awsSigv4 scheme signs with @agboss/core/cloud, from secrets, and never prints a key", async () => {
    copyFileSync(join(fixtures, "aws.yaml"), join(project, "aws.yaml"));
    await generate("gateway", { url: "aws.yaml" });

    const service = file("src/services/gateway-api.service.ts");
    expect(service).toContain(
      'import { awsCredentialSourceOf, signAwsRequest } from "@agboss/core/cloud";',
    );
    expect(service).toContain("await this.signSigv4(headers, { method, url, body })");
    expect(service).toContain("this.config.gatewayAwsSecretAccessKey?.reveal()");
    expect(service).toContain("this.config.gatewayAwsSessionToken?.reveal()");
    expect(service).not.toContain("console.");
    const env = file("src/config/app.env.ts");
    expect(env).toContain(
      'gatewayAwsSecretAccessKey: secret.optional("GATEWAY_AWS_SECRET_ACCESS_KEY")',
    );
    expect(env).toContain('gatewayAwsAccessKeyId: secret.optional("GATEWAY_AWS_ACCESS_KEY_ID")');
    expect(env).toContain('gatewayAwsSessionToken: secret.optional("GATEWAY_AWS_SESSION_TOKEN")');
    expect(env).toContain('gatewayAwsRoleArn: env.optional("GATEWAY_AWS_ROLE_ARN")');
    expect(env).toContain('env("GATEWAY_AWS_REGION", { default: "eu-west-1" })');
    expect(env).toContain('env("GATEWAY_AWS_SERVICE", { default: "execute-api" })');
    await expectGreen();
  }, 600_000);

  it("AC4: --auth aws-sigv4 makes the same client for a document with no such scheme", async () => {
    const dir = await freshSecureProject("sigv4");
    try {
      await generate("mesh", { url: "secure.yaml", auth: "aws-sigv4" }, "vet-agent", dir);
      const service = readFileSync(join(dir, "src/services/mesh-api.service.ts"), "utf8");
      expect(service).toContain("signAwsRequest(");
      expect(service).toContain("this.config.meshAwsRegion");
      expect(service).not.toContain("Bearer");
      // the forced scheme is in the place of every one the document names; a public operation stays public
      expect(service).toContain('schemes.includes("default")');
      expect(readFileSync(join(dir, "src/tools/list-grants.tool.ts"), "utf8")).toContain(
        'auth: ["default"],',
      );
      expect(readFileSync(join(dir, "src/tools/list-secrets.tool.ts"), "utf8")).toContain(
        'auth: ["default"],',
      );
      expect(readFileSync(join(dir, "src/tools/get-status.tool.ts"), "utf8")).toContain(
        "auth: [],",
      );
      await expectGreen(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 600_000);
});

describe("AC4: agboss generate openapi --sync", () => {
  it("AC4: adds the operations the document added, updates the changed, unwires and deletes the dropped, keeps @Tool options, and a second sync changes nothing", async () => {
    const tool = file("src/tools/delete-pet.tool.ts")
      .replace("  timeout: seconds(30),", "  timeout: seconds(30),\n  maxResultSize: kilobytes(4),")
      .replace(
        'import { seconds } from "@agboss/core/units";',
        'import { kilobytes, seconds } from "@agboss/core/units";',
      );
    writeFileSync(join(project, "src/tools/delete-pet.tool.ts"), tool);
    const doc = readFileSync(join(project, "pets.yaml"), "utf8")
      .replace("summary: Remove a pet\n", "summary: Remove a pet for good\n")
      .replace(
        "  /pets:\n",
        '  /owners:\n    get:\n      operationId: listOwners\n      summary: Every owner\n      responses:\n        "200":\n          description: The owners\n          content:\n            application/json:\n              schema:\n                type: array\n                items:\n                  type: string\n  /pets:\n',
      )
      .replace(
        / {4}post:\n {6}operationId: createPet[\s\S]*?\$ref: "#\/components\/schemas\/Pet"\ncomponents:/,
        "components:",
      );
    writeFileSync(join(project, "pets.yaml"), doc);

    const dry = await agboss(
      ["generate", "openapi", "pets", "--sync", "--dry-run", "--json"],
      project,
    );
    const synced = await agboss(["generate", "openapi", "pets", "--sync", "--json"], project);

    expect(dry.code, dry.stderr).toBe(0);
    expect(JSON.parse(dry.stdout).result).toMatchObject({ synced: "pets", dryRun: true });
    expect(synced.code, synced.stderr).toBe(0);
    const result = JSON.parse(synced.stdout).result as Record<string, string[]>;
    expect(result).toMatchObject({
      synced: "pets",
      addedOperations: ["list-owners-tool"],
      updatedOperations: ["delete-pet-tool"],
      removedOperations: ["create-pet-tool"],
    });
    expect(existsSync(join(project, "src/tools/list-owners.tool.ts"))).toBe(true);
    expect(existsSync(join(project, "src/tools/create-pet.tool.ts"))).toBe(false);
    expect(existsSync(join(project, "src/dto/create-pet-body.dto.ts"))).toBe(false);
    const agent = file("src/agents/keeper/keeper.agent.ts");
    expect(agent).toContain("ListOwnersTool");
    expect(agent).not.toContain("CreatePetTool");
    expect(file("src/tools/delete-pet.tool.ts")).toContain("maxResultSize: kilobytes(4)");
    expect(file("src/tools/delete-pet.tool.ts")).toContain("Remove a pet for good");
    await expectGreen();
    const before = file("src/services/pets-api.service.ts");

    const again = await agboss(["generate", "openapi", "pets", "--sync", "--json"], project);

    expect(JSON.parse(again.stdout).result).toMatchObject({
      addedOperations: [],
      updatedOperations: [],
      removedOperations: [],
    });
    expect(file("src/services/pets-api.service.ts")).toBe(before);
    expect(file("src/tools/delete-pet.tool.ts")).toContain("maxResultSize: kilobytes(4)");
  }, 900_000);

  it("AC4: --sync of a name with no generated client is exit 2", async () => {
    const run = await agboss(["generate", "openapi", "nothing", "--sync", "--json"], project);

    expect(run.code).toBe(2);
    expect(JSON.parse(run.stdout).error.message).toContain("generate it first");
  });
});
