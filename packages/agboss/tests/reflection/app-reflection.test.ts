/**
 * #1664: `@Application({ reflection })` as an application runs it — recorded by default, not at all when disabled, a policy that is
 * not bounded refused at the assembly, another tenant's runs never read, a dry run never counted, and the `ReflectionService`
 * injected in an action of a project's own reflection workflow (AC3).
 */
import { describe, expect, it } from "vitest";
import type { Class } from "../../src/components/injection.js";
import { applicationOf } from "../../src/application/assemble.js";
import {
  Application,
  Reflection,
  ReflectionService,
  Ttl,
  ValidationError,
} from "../../src/index.js";
import { ReflectionRollupRepository } from "../../src/stores/index.js";
import type { ReflectionPolicyConfig } from "../../src/reflection/policy.js";
import { callTool, replyWith, testWith } from "../../src/testing/index.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { asFixture } from "../helpers/as-fixture.js";
import { execute } from "../helpers/flow.js";
import {
  DigestWorkflowStart,
  LookupTool,
  NoTtlApplication,
  ReflectingApplication,
  SilentApplication,
  SupportAgent,
  SupportWorkflow,
  SupportWorkflowStart,
  TenantedReflectingApplication,
} from "./fixtures/reflection.applications.js";

const TENANT = { tenantId: "default" } as const;

describe("#1664: an application records its runs by default", () => {
  testWith(ReflectingApplication)(
    "app.reflection and the injected service read the same rollups",
    async ({ app, mockModel }) => {
      mockModel(SupportAgent).thenReturn(replyWith("Done."));
      await execute(app, SupportWorkflowStart, { text: "hi" });

      const summary = await app.reflection.summarize(TENANT);

      expect(summary.totals).toMatchObject({ totalRuns: 1, succeededRuns: 1, failedRuns: 0 });
      expect(await app.get(ReflectionService).summarize(TENANT)).toEqual(summary);
    },
  );

  testWith(ReflectingApplication)(
    "AC3: an action of a reflection workflow reads the hotspots of the others at no model cost",
    async ({ app, mockModel }) => {
      const spin = callTool(LookupTool, { query: "x" });
      const agent = mockModel(SupportAgent).thenReturn(spin, spin, spin);
      await expect(execute(app, SupportWorkflowStart, { text: "find x" })).rejects.toThrow();
      const calls = agent.requests.length;

      const digest = await execute(app, DigestWorkflowStart, { text: "default" });

      expect(digest.output).toEqual({ text: "tool-spin-hotspot at support-agent" });
      expect(digest.spend.totalUsd).toBe(0);
      expect(agent.requests).toHaveLength(calls);
    },
  );

  testWith(ReflectingApplication)(
    "a simulated run is not counted: its rollup is written to the dry run's own store",
    async ({ app, mockModel }) => {
      mockModel(SupportAgent).thenReturn(replyWith("Done."));

      await app.simulate(SupportWorkflowStart, { text: "hi" } as never);

      expect((await app.reflection.summarize(TENANT)).totals.totalRuns).toBe(0);
    },
  );
});

describe("#1664: an application that records nothing", () => {
  for (const [name, App] of [
    ["Reflection.disabled()", SilentApplication],
    ["rollupTtl: Ttl.None", NoTtlApplication],
  ] as readonly (readonly [string, Class])[])
    testWith(App)(`${name} writes no rollup and no sample`, async ({ app, mockModel }) => {
      const spin = callTool(LookupTool, { query: "x" });
      mockModel(SupportAgent).thenReturn(replyWith("Done."), spin, spin, spin);

      await execute(app, SupportWorkflowStart, { text: "hi" });
      await expect(execute(app, SupportWorkflowStart, { text: "find x" })).rejects.toThrow();

      expect((await app.reflection.summarize(TENANT)).totals.totalRuns).toBe(0);
      const store = app.resolve(ReflectionRollupRepository);
      expect(await store.queryBuckets({ scope: "include-canaries" })).toEqual([]);
      expect(await app.reflection.listAnomalies({ ...TENANT, limit: 10 })).toEqual([]);
    });
});

describe("#1664: a read is of one tenant", () => {
  testWith(TenantedReflectingApplication)(
    "another tenant's runs are not in it, and a read that names no tenant is refused before the store is read",
    async ({ app, mockModel }) => {
      mockModel(SupportAgent).thenReturn(replyWith("Done."));
      await execute(app, SupportWorkflowStart, { text: "hi" }, {
        tenant: { tenantId: "acme", plan: "pro" },
      } as never);

      expect((await app.reflection.summarize({ tenantId: "acme" })).totals.totalRuns).toBe(1);
      expect((await app.reflection.summarize({ tenantId: "globex" })).totals.totalRuns).toBe(0);
      const none = asFixture<{ tenantId: string; limit: number; executionId: string }>({
        limit: 5,
        executionId: "execution-1",
      });
      const { reflection } = app;
      for (const read of [
        reflection.summarize(none),
        reflection.detectHotspots(none),
        reflection.listAnomalies(none),
        reflection.getSample(none),
      ])
        await expect(read).rejects.toBeInstanceOf(ValidationError.TenantRequired);
      await expect(reflection.summarize({ tenantId: "acme\uD800" })).rejects.toBeInstanceOf(
        ValidationError.DtoInvalid,
      );
    },
  );
});

/** The assembly of an application with `reflection`. */
const assembledWith = (reflection: ReflectionPolicyConfig) => {
  @Application({
    name: "policy-application",
    modelProvider: TestModelProvider,
    version: "1.0.0",
    workflows: [SupportWorkflow],
    budgets: TEST_BUDGETS,
    reflection,
  })
  class PolicyApplication {}
  return applicationOf(PolicyApplication);
};

describe("#1664: the policy is checked at the assembly", () => {
  it.each([
    ["reflection.unbounded-ttl", { rollupTtl: Ttl.Forever }],
    ["reflection.unbounded-ttl", { anomalyTtl: Ttl.Forever }],
    ["reflection.invalid-reservoir", { anomalyReservoirPerBucket: 201 }],
    ["reflection.invalid-window", { bucketWindow: "2h" }],
  ])("%s refuses %o", async (code, options) => {
    await expect(
      assembledWith(
        Reflection.periodic(asFixture<Omit<ReflectionPolicyConfig, "enabled">>(options)),
      ),
    ).rejects.toThrow(code);
  });

  it("an option it does not know is refused by name", async () => {
    await expect(
      assembledWith(asFixture<ReflectionPolicyConfig>({ enabled: true, rolupTtl: days(1) })),
    ).rejects.toThrow("rolupTtl");
  });
});
