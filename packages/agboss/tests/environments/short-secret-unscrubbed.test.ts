/**
 * #1843 — a secret shorter than `SHORTEST_SECRET` (8) cannot be scrubbed from echoed provider responses: the application
 * warns at start with `[environment.short-secret-unscrubbed]`, naming the field and variable, never the value.
 */
import { describe, expect, it, vi } from "vitest";
import { Application, Workflow, WorkflowFinish, WorkflowStart, secret } from "../../src/index.js";
import { WorkflowStartTextDto } from "../../src/dto/index.js";
import { ModelCost, ModelProvider, OpenRouterDriver } from "../../src/models/index.js";
import { createAppWith } from "../../src/application/create-app.js";
import { resolvedSecret } from "../../src/environments/secret.js";
import { shortSecretsOf } from "../../src/application/short-secrets.js";
import { applicationOf } from "../../src/application/assemble.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days, minutes, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { onStart } from "../helpers/flow.js";
import { Ttl } from "../../src/units/index.js";

const SHORT_KEY = "abcd";
const OK_KEY = "12345678";
const API_KEY = secret("SHORT_SECRET_TEST_KEY");
const OPTIONAL_KEY = secret.optional("SHORT_SECRET_OPT_KEY");

@ModelProvider({
  name: "short-secret-model-provider",
  description: "Provider using a secret",
  driver: OpenRouterDriver({
    apiKey: API_KEY,
    baseUrl: "https://example.invalid/v1",
  }),
  timeout: seconds(10),
  maxStreamDuration: minutes(5),
  cost: ModelCost.fromResponse(),
})
class ShortSecretModelProvider {}

@ModelProvider({
  name: "optional-secret-model-provider",
  description: "Provider using an optional secret",
  driver: OpenRouterDriver({
    apiKey: OPTIONAL_KEY,
    baseUrl: "https://example.invalid/v1",
  }),
  timeout: seconds(10),
  maxStreamDuration: minutes(5),
  cost: ModelCost.fromResponse(),
})
class OptionalSecretModelProvider {}

@WorkflowStart({
  name: "short-secret-workflow-start",
  description: "start",
  input: WorkflowStartTextDto,
})
class ShortStart {}

@WorkflowFinish({
  name: "short-secret-workflow-finish",
  description: "finish",
  output: WorkflowStartTextDto,
})
class ShortFinish {}

@Workflow({
  name: "short-secret-workflow",
  version: "1.0.0",
  runTtl: days(1),
  historyTtl: Ttl.Forever,
  flow: [onStart(ShortStart).toFinish(ShortFinish)] as never,
})
class ShortWorkflow {}

@Application({
  name: "short-secret-application",
  version: "1.0.0",
  modelProvider: TestModelProvider,
  providers: [ShortSecretModelProvider, OptionalSecretModelProvider],
  workflows: [ShortWorkflow],
  budgets: TEST_BUDGETS,
})
class ShortSecretApplication {}

describe("#1843: environment.short-secret-unscrubbed", () => {
  it("warns at start with code, field and variable, never the value", async () => {
    const logged: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      logged.push(String(chunk));
      return true;
    });
    const app = await createAppWith(ShortSecretApplication, {
      processEnv: { SHORT_SECRET_TEST_KEY: SHORT_KEY },
      handleSignals: false,
      registersBuild: false,
    }).finally(() => {
      spy.mockRestore();
    });
    try {
      const matching = app.warnings.filter((w) =>
        w.includes("environment.short-secret-unscrubbed"),
      );
      expect(matching).toHaveLength(1);
      expect(matching[0]).toContain("ShortSecretModelProvider.driver.settings.apiKey");
      expect(matching[0]).toContain("SHORT_SECRET_TEST_KEY");
      expect(matching[0]).not.toContain(SHORT_KEY);
      expect(logged.some((line) => line.includes("environment.short-secret-unscrubbed"))).toBe(
        true,
      );
      expect(logged.join("\n")).not.toContain(SHORT_KEY);
    } finally {
      await app.close();
    }
  });

  it("does not warn for a secret of length 8 or an unset optional secret", async () => {
    const app = await createAppWith(ShortSecretApplication, {
      processEnv: { SHORT_SECRET_TEST_KEY: OK_KEY },
      handleSignals: false,
      registersBuild: false,
    });
    try {
      const matching = app.warnings.filter((w) =>
        w.includes("environment.short-secret-unscrubbed"),
      );
      expect(matching).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("checks resolved rotating secrets too, never returning the value", async () => {
    const assembled = await applicationOf(ShortSecretApplication, {});
    const resolved = new Map<unknown, ReturnType<typeof resolvedSecret>>([
      [API_KEY, resolvedSecret("SHORT_SECRET_TEST_KEY", "xyz")],
    ]);
    const found = shortSecretsOf(assembled, {}, resolved);
    expect(found).toEqual([
      {
        variable: "SHORT_SECRET_TEST_KEY",
        field: "ShortSecretModelProvider.driver.settings.apiKey",
      },
    ]);
    expect(JSON.stringify(found)).not.toContain("xyz");
  });
});
