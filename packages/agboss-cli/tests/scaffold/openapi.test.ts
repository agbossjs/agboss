/**
 * #193: `agboss generate openapi` — one tool per operation with input/output DTOs, an injectable client,
 * wired into the agent and the workflow's providers. The generated code compiles, passes lint,
 * prettier and its own tests, and the tools send the right method, URL and body.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { envNotesOf } from "../../src/cli/generate.js";
import { helpFor } from "../../src/cli/usage.js";
import { ScaffoldUsageError } from "../../src/scaffold/errors.js";
import { specFromFlags } from "../../src/scaffold/flags.js";
import { planGenerate } from "../../src/scaffold/generate.js";
import type { WorkflowSpec } from "../../src/scaffold/plan.js";
import { planProject } from "../../src/scaffold/project.js";
import { applyChanges } from "../../src/scaffold/write.js";
import { ZOO_CHECK } from "../fixtures/openapi/zoo-check.js";
import { run as runIn, writeTypes } from "./project-checks.js";

const repo = new URL("../../../..", import.meta.url).pathname;
const bin = (path: string): string => join(repo, "node_modules", path);
const tmp = new URL("../../.scaffold-tmp", import.meta.url).pathname;
const project = join(tmp, `zoo-${String(process.pid)}`);
const spec = new URL("../fixtures/openapi/pets.yaml", import.meta.url).pathname;
const workflow = "zoo-workflow";
const agboss = join(repo, "packages/agboss-cli/bin/agboss.js");

const run = (command: string, args: readonly string[], cwd = project) => runIn(command, args, cwd);
const file = (path: string): string => readFileSync(join(project, "src", path), "utf8");

beforeAll(async () => {
  mkdirSync(tmp, { recursive: true });
  const workflowSpec = specFromFlags("zoo", {
    yes: true,
    agents: "keeper-agent:Looks after pets,vet-agent:Treats pets",
    mcp: "none",
    rag: "none",
  }) as WorkflowSpec;
  await applyChanges(project, { create: planProject(workflowSpec), modify: [] });
});

afterAll(async () => {
  rmSync(project, { recursive: true, force: true });
});

describe("agboss generate openapi", async () => {
  it("AC1: tools per operation that compile, pass lint, prettier and tests, wired, calling the API right", async () => {
    const plan = await planGenerate(
      "openapi",
      "pets",
      { workflow, agent: "keeper-agent", url: spec },
      project,
    );
    // the person's own .env is never written: they are told what it lacks
    expect(envNotesOf(project, plan).join("\n")).toMatch(
      /^set .*AGBOSS_IDEMPOTENCY_SECRET.* in your \.env/,
    );
    const written = await applyChanges(project, plan);
    writeFileSync(join(project, "tests/workflows/zoo/pets-openapi.test.ts"), ZOO_CHECK);

    await writeTypes(project);
    const tsc = await run(bin("typescript/bin/tsc"), ["-p", join(project, "tsconfig.json")]);
    expect(tsc.out).toBe("");
    const tests = await run(bin("vitest/vitest.mjs"), ["run", "--root", project]);
    expect(tests.ok, tests.out).toBe(true);
    // the generated tests (stubbed API), the project's ApiService test (#239), the three budgets' and the two
    // agents' tests (#998) and the hand-written testWith check all ran
    expect(tests.out).toMatch(/Tests\s+15 passed/);
    const lint = await run(
      bin("eslint/bin/eslint.js"),
      ["--no-ignore", join(project, "src")],
      repo,
    );
    expect(lint.ok, lint.out).toBe(true);
    // the files it writes and the rewired agent (the workflow module is not prettier-clean from `agboss create`)
    const files = [...plan.create.map((f) => f.path), "src/agents/keeper/keeper.agent.ts"].map(
      (path) => join(project, path),
    );
    const prettier = await run(
      bin("prettier/bin/prettier.cjs"),
      ["--check", "--ignore-path", join(tmp, "none"), ...files],
      repo,
    );
    expect(prettier.ok, prettier.out).toBe(true);
    const described = await run(agboss, ["describe"]);
    expect(described.ok, described.out).toBe(true);
    for (const tool of ["get-pet-tool", "delete-pet-tool", "list-pets-tool", "create-pet-tool"])
      expect(described.out).toContain(`· ${tool} (local)`);

    // layout: src/tools/<operation>.tool.ts, tests/tools/<operation>.tool.test.ts, src/dto/<class>.dto.ts and src/services/<name>-api.service.ts
    expect(written.sort()).toEqual(
      [
        ".env.example",
        "src/config/app.env.ts",
        "src/storages/zoo.database-storage.ts",
        "tests/agents/keeper/keeper.agent.test.ts",
        "src/services/pets-api.service.ts",
        "src/dto/create-pet-body-owner.dto.ts",
        "src/dto/create-pet-body.dto.ts",
        "src/dto/create-pet-input.dto.ts",
        "src/dto/create-pet-output-owner.dto.ts",
        "src/dto/create-pet-output.dto.ts",
        "src/dto/delete-pet-input.dto.ts",
        "src/dto/get-pet-input.dto.ts",
        "src/dto/get-pet-output-owner.dto.ts",
        "src/dto/get-pet-output.dto.ts",
        "src/dto/list-pets-output-items-item-owner.dto.ts",
        "src/dto/list-pets-output-items-item.dto.ts",
        "src/dto/list-pets-output.dto.ts",
        "tests/services/pets-api.service.test.ts",
        "tests/tools/create-pet.tool.test.ts",
        "src/tools/create-pet.tool.ts",
        "tests/tools/delete-pet.tool.test.ts",
        "src/tools/delete-pet.tool.ts",
        "tests/tools/get-pet.tool.test.ts",
        "src/tools/get-pet.tool.ts",
        "tests/tools/list-pets.tool.test.ts",
        "src/tools/list-pets.tool.ts",
        "src/agents/keeper/keeper.agent.ts",
        "src/workflows/zoo/zoo.workflow.ts",
      ].sort(),
    );
    expect(file("agents/keeper/keeper.agent.ts")).toContain(
      "tools: [GetPetTool, DeletePetTool, ListPetsTool, CreatePetTool]",
    );
    expect(file("workflows/zoo/zoo.workflow.ts")).toContain(
      "providers: [ApiService, PetsApiService]",
    );
    // #280: an @Injectable named by its role, injected as the field named after it
    expect(file("tools/get-pet.tool.ts")).toContain(
      "constructor(private readonly petsApiReadPort: PetsApiReadPort) {}",
    );
    expect(file("tools/get-pet.tool.ts")).toContain('name: "get-pet-tool",');
    // typed DTOs, no `any`; path parameters filled in
    expect(file("tools/get-pet.tool.ts")).toContain(
      "async execute(input: GetPetInput): Promise<GetPetOutput> {",
    );
    expect(file("tools/delete-pet.tool.ts")).toContain(
      "async execute(input: DeletePetInput): Promise<PlainTextDto> {",
    );
    expect(file("tools/list-pets.tool.ts")).toContain("async execute(): Promise<ListPetsOutput> {");
    expect(file("tools/get-pet.tool.ts")).toContain(
      "path: `/pets/${encodeURIComponent(String(input.id))}`",
    );
    expect(file("tools/get-pet.tool.ts")).not.toContain("implements ToolHandler");
  }, 300_000);

  it("an application with no storage (a project of before #998) gets one, in memory under the test profile", async () => {
    const old = join(tmp, `zoo-old-${String(process.pid)}`);
    const flags = { yes: true, agents: "keeper-agent:Looks after pets", mcp: "none", rag: "none" };
    const files = planProject(specFromFlags("zoo", flags) as WorkflowSpec)
      .filter(({ path }) => !path.includes("/storages/"))
      .map((one) => ({
        ...one,
        content: one.content.replace(/^.*(DatabaseStorage|sqlitePath).*\n/gmu, ""),
      }));
    try {
      await applyChanges(old, { create: files, modify: [] });
      const plan = await planGenerate(
        "openapi",
        "pets",
        { workflow, agent: "keeper-agent", url: spec },
        old,
      );
      const changed = (path: string): string | undefined =>
        plan.modify.find((one) => one.path === path)?.content;

      expect(plan.create.map(({ path }) => path)).toContain("src/storages/zoo.database-storage.ts");
      expect(changed("src/zoo.application.ts")).toContain("storage: ZooDatabaseStorage");
      expect(changed("src/config/test.config.ts")).toContain('sqlitePath: ":memory:"');
      expect(changed("src/config/app.env.ts")).toContain("sqlitePath: env(");
    } finally {
      rmSync(old, { recursive: true, force: true });
    }
  });

  it("--operations picks operations; a missing --url, an unknown operation and Swagger 2 are errors", async () => {
    const plan = await planGenerate(
      "openapi",
      "more pets",
      { workflow, agent: "vet-agent", url: spec, operations: "listPets" },
      project,
    );
    expect(plan.create.map((f) => f.path)).toEqual([
      "src/services/more-pets-api.service.ts",
      "tests/services/more-pets-api.service.test.ts",
      "src/dto/list-pets-output-items-item-owner.dto.ts",
      "src/dto/list-pets-output-items-item.dto.ts",
      "src/dto/list-pets-output.dto.ts",
      "src/tools/list-pets.tool.ts",
      "tests/tools/list-pets.tool.test.ts",
    ]);
    await expect(
      planGenerate("openapi", "pets", { workflow, agent: "vet-agent" }, project),
    ).rejects.toThrow(
      new ScaffoldUsageError(
        "agboss generate openapi needs --url <OpenAPI document: a file or a URL>",
      ),
    );
    await expect(
      planGenerate(
        "openapi",
        "pets",
        { workflow, agent: "vet-agent", url: spec, operations: "feed" },
        project,
      ),
    ).rejects.toThrow(
      /No operation "feed" in the document — one of: get-pet-tool, delete-pet-tool, list-pets-tool, create-pet-tool/,
    );
    const swagger = join(project, "swagger.json");
    writeFileSync(
      swagger,
      JSON.stringify({ swagger: "2.0", info: { title: "x", version: "1" }, paths: {} }),
    );
    await expect(
      planGenerate("openapi", "pets", { workflow, agent: "vet-agent", url: swagger }, project),
    ).rejects.toThrow(/only OpenAPI 3.x documents are supported/);
  });

  it("the CLI: --dry-run --json writes nothing; exit 2 for usage, 4 when it exists; help lists the flags", async () => {
    const args = ["generate", "openapi", "shop", "--workflow", workflow, "--agent", "vet-agent"];
    const dry = await run(agboss, [...args, "--url", spec, "--dry-run", "--json"]);
    expect(dry.ok, dry.out).toBe(true);
    const envelope = JSON.parse(dry.stdout) as {
      ok: boolean;
      result: { dryRun: boolean; plan: { create: { path: string }[] } };
    };
    expect(envelope).toMatchObject({ ok: true, result: { dryRun: true } });
    const created = envelope.result.plan.create.map((f) => f.path);
    expect(created).toContain("src/services/shop-api.service.ts");
    expect(existsSync(join(project, "src/services/shop-api.service.ts"))).toBe(false);

    const missing = await run(agboss, args);
    expect(missing.status).toBe(2);
    expect(missing.out).toContain("needs --url");
    const unknown = await run(agboss, [...args, "--url", spec, "--operations", "feed"]);
    expect(unknown.status, unknown.out).toBe(2);
    expect(unknown.out).toContain('No operation "feed"');
    const again = await run(agboss, [
      "generate",
      "openapi",
      "pets",
      "--workflow",
      workflow,
      "--agent",
      "keeper-agent",
      "--url",
      spec,
    ]);
    expect(again.status, again.out).toBe(4);

    expect(helpFor("generate")).toMatch(
      /<workflow\|agent\|router\|arbiter\|tool\|action\|service\|channel\|guardrail\|pii-policy\|judge\|eval-suite\|mcp\|rag\|openapi\|eval-case>/,
    );
    expect(helpFor("generate")).toContain("--url <file|url>");
    expect(helpFor("generate")).toContain("--operations <ids>");
  });

  it("AC1/AC2: a GET/PUT/DELETE/keyed POST/bare POST spec with Bearer auth passes check, gate check and its tests", async () => {
    const billing = new URL("../fixtures/openapi/billing.yaml", import.meta.url).pathname;
    const plan = await planGenerate(
      "openapi",
      "billing",
      { workflow, agent: "vet-agent", url: billing },
      project,
    );
    await applyChanges(project, plan);

    // the credential is a secret of the application's defineEnv, never a literal of the client
    expect(file("config/app.env.ts")).toContain('billingApiKey: secret("BILLING_API_KEY"),');
    const service = file("services/billing-api.service.ts");
    expect(service).toContain("this.config.billingApiKey.reveal()");
    expect(service).not.toMatch(/test-secret|Bearer [a-z]/);
    expect(service).toContain(
      '@AllowAmbientEffects({ reason: "Generated OpenAPI HTTP client for Billing" })',
    );
    // GET never reaches a writing port (#1459 AC3)
    expect(file("tools/get-invoice.tool.ts")).toContain("BillingApiReadPort");
    expect(file("tools/get-invoice.tool.ts")).not.toContain("WritePort");
    expect(file("tools/get-invoice.tool.ts")).toContain('effect: "read-only"');
    expect(file("tools/get-invoice.tool.ts")).not.toContain("readOnly");
    expect(file("tools/replace-invoice.tool.ts")).toContain("this.idempotency.fenced(");
    expect(file("tools/create-invoice.tool.ts")).toContain("this.idempotency.sendOnce({");
    expect(file("tools/create-invoice.tool.ts")).toContain(
      "OutboundRecovery.replayWithin(hours(24))",
    );
    expect(file("tools/create-invoice.tool.ts")).toContain(
      '"Idempotency-Key": call.idempotencyKey',
    );
    expect(file("tools/send-reminder.tool.ts")).toContain('effect: "at-least-once"');
    expect(file("tools/send-reminder.tool.ts")).not.toContain("private readonly idempotency");

    await writeTypes(project);
    const tsc = await run(bin("typescript/bin/tsc"), ["-p", join(project, "tsconfig.json")]);
    expect(tsc.out).toBe("");
    const checked = await run(agboss, ["check"]);
    expect(checked.ok, checked.out).toBe(true);
    expect(checked.out).not.toMatch(/\[(effect|state|limits)\./);
    const gate = await run(agboss, ["gate", "check", "pull-request"]);
    expect(gate.ok, gate.out).toBe(true);
    const tests = await run(bin("vitest/vitest.mjs"), ["run", "--root", project]);
    expect(tests.ok, tests.out).toBe(true);
    const lint = await run(
      bin("eslint/bin/eslint.js"),
      ["--no-ignore", join(project, "src")],
      repo,
    );
    expect(lint.ok, lint.out).toBe(true);
    const files = plan.create.map((f) => join(project, f.path));
    const prettier = await run(
      bin("prettier/bin/prettier.cjs"),
      ["--check", "--ignore-path", join(tmp, "none"), ...files],
      repo,
    );
    expect(prettier.ok, prettier.out).toBe(true);

    const described = await run(agboss, ["describe", "--json"]);
    expect(described.ok, described.out).toBe(true);
    const text = JSON.stringify(JSON.parse(described.stdout));
    for (const [tool, effect] of [
      ["get-invoice-tool", "read-only"],
      ["replace-invoice-tool", "idempotent"],
      ["delete-invoice-tool", "idempotent"],
      ["create-invoice-tool", "idempotent"],
      ["send-reminder-tool", "at-least-once"],
    ] as const)
      expect(text, tool).toMatch(new RegExp(`"name":"${tool}"[^{}]*"effect":"${effect}"`));
  }, 600_000);

  it("--idempotency-header keys a POST that carries that header; a document key header needs no flag", async () => {
    const billing = new URL("../fixtures/openapi/billing.yaml", import.meta.url).pathname;
    const keyed = await planGenerate(
      "openapi",
      "mailer",
      {
        workflow,
        agent: "keeper-agent",
        url: billing,
        operations: "sendReminder",
        idempotencyHeader: "X-Req-Id",
      },
      project,
    );
    const tool = keyed.create.find((f) => f.path.endsWith("send-reminder.tool.ts"))?.content ?? "";
    expect(tool).toContain('effect: "idempotent"');
    expect(tool).toContain('"X-Req-Id": call.idempotencyKey');
    const bare = await planGenerate(
      "openapi",
      "mailer",
      { workflow, agent: "keeper-agent", url: billing, operations: "sendReminder" },
      project,
    );
    const bareTool =
      bare.create.find((f) => f.path.endsWith("send-reminder.tool.ts"))?.content ?? "";
    expect(bareTool).toContain('effect: "at-least-once"');
    expect(bareTool).toContain("reason:");
    expect(bareTool).not.toContain("Idempotency,");
  });

  it("apiKey schemes in a header and the query become secrets of the defineEnv, sent by the client", async () => {
    const metrics = new URL("../fixtures/openapi/metrics.yaml", import.meta.url).pathname;
    const plan = await planGenerate(
      "openapi",
      "metrics",
      { workflow, agent: "keeper-agent", url: metrics },
      project,
    );
    await applyChanges(project, plan);
    const env = file("config/app.env.ts");
    expect(env).toContain('metricsKeyHeaderApiKey: secret("METRICS_KEY_HEADER_API_KEY"),');
    expect(env).toContain('metricsKeyQueryApiKey: secret("METRICS_KEY_QUERY_API_KEY"),');
    const service = file("services/metrics-api.service.ts");
    expect(service).toContain(
      'headers["x-api-key"] = this.config.metricsKeyHeaderApiKey.reveal();',
    );
    expect(service).toContain(
      'url.searchParams.set("api_key", this.config.metricsKeyQueryApiKey.reveal());',
    );
    // a document of reads only needs no storage and calls no Idempotency
    expect(service).toContain('effect: "reads"');
    expect(service).not.toContain("WritePort");
    expect(file("tools/list-series.tool.ts")).not.toContain("Idempotency");

    await writeTypes(project);
    const tsc = await run(bin("typescript/bin/tsc"), ["-p", join(project, "tsconfig.json")]);
    expect(tsc.out).toBe("");
    const checked = await run(agboss, ["check"]);
    expect(checked.ok, checked.out).toBe(true);
    const tests = await run(bin("vitest/vitest.mjs"), ["run", "--root", project]);
    expect(tests.ok, tests.out).toBe(true);
  }, 600_000);
});
