/**
 * #1650 — the setup file loads, once and before the first test, the modules the first execution of
 * a project's test would load inside its own 5 s: `warmExecution()` loads each lazily loaded module
 * on that path, names only modules the core really loads lazily, and leaves no core module to load
 * during assembly or the first execution (agent with a tool call, pause and answer, on in-memory
 * and SQLite stores) in a fresh plain-Node process over `dist/`.
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, normalize, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { loadsInFlight } from "../../src/infrastructure/clock.js";
import { warmExecution } from "../../src/testing/warm-execution.js";
import { runNode } from "../helpers/process.js";

const src = new URL("../../src/", import.meta.url).pathname;
const dist = new URL("../../dist/", import.meta.url);
const dir = mkdtempSync(join(tmpdir(), "agboss-warm-execution-"));

function sourcesIn(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => join(entry.parentPath, entry.name));
}

/** The modules every source loads with `lazyLoad(import("…"))`, as paths under src/. */
function lazyTargets(files: readonly string[] = sourcesIn(src)): Set<string> {
  const found = new Set<string>();
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(/lazyLoad\(\s*import\("([^"]+)"\)/g))
      found.add(relative(src, normalize(join(dirname(file), match[1] ?? ""))));
  }
  return found;
}

const warmList = (): string[] => {
  const text = readFileSync(join(src, "testing/warm-execution.ts"), "utf8");
  return [...text.matchAll(/lazyLoad\(import\("\.\.\/([^"]+)"\)\)/g)].map((m) =>
    (m[1] ?? "").replace(/\.js$/, ".ts"),
  );
};

/**
 * Plain-Node probe over `dist/` (same `registerHooks` approach as `tests/public-api/side-effects.test.ts`):
 * loads the core and runs `warmExecution()`, snapshots every resolved module under `dist/`, then
 * builds and executes (a) an agent with a scripted model and one tool call and (b) a pause and its
 * answer, on both the in-memory stores and SQLite. Prints any core module resolved only after warm-up.
 */
const PROBE = `import { registerHooks } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const distUrl = process.argv[2];
const loaded = new Set();
registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    if (resolved.url.startsWith(distUrl)) loaded.add(resolved.url);
    return resolved;
  },
});

const core = await import(distUrl + "index.js");
const dto = await import(distUrl + "dto/index.js");
const units = await import(distUrl + "units/index.js");
const { TestModelProvider } = await import(distUrl + "testing/test-model-provider.js");
const { callTool, replyWith } = await import(distUrl + "testing/script.js");
const { warmExecution } = await import(distUrl + "testing/warm-execution.js");
const { TestEnvironment } = await import(distUrl + "testing/environment.js");
const { createTestApp } = await import(distUrl + "testing/test-app.js");

await warmExecution();
const warmed = new Set(loaded);

const applyClass = (decorator, cls) => {
  const metadata = Object.create(cls[Symbol.metadata] ?? null);
  const ctx = { kind: "class", name: cls.name, metadata, addInitializer() {} };
  const next = decorator(cls, ctx) ?? cls;
  Object.defineProperty(next, Symbol.metadata, { value: metadata, configurable: true });
  return next;
};
const applyField = (decorator, cls, fieldName) => {
  const metadata = cls[Symbol.metadata] ?? Object.create(null);
  const ctx = {
    kind: "field",
    name: fieldName,
    static: false,
    private: false,
    access: {
      has: (o) => fieldName in o,
      get: (o) => o[fieldName],
      set: (o, v) => { o[fieldName] = v; },
    },
    addInitializer() {},
    metadata,
  };
  decorator(undefined, ctx);
  Object.defineProperty(cls, Symbol.metadata, { value: metadata, configurable: true });
};
const makeDto = (name, fields) => {
  class D {}
  Object.defineProperty(D, "name", { value: name });
  for (const [key, dec] of Object.entries(fields)) applyField(dec, D, key);
  return D;
};

const AskDto = makeDto("AskDto", { text: dto.Text({ prompt: "input text" }) });
const EchoInput = makeDto("EchoInput", { text: dto.Text({ prompt: "text" }) });
const EchoOutput = makeDto("EchoOutput", { text: dto.Text({ prompt: "text" }) });
const DoneDto = makeDto("DoneDto", { text: dto.Text({ prompt: "done text" }) });
const DecisionDto = makeDto("DecisionDto", { approved: dto.Bool({ prompt: "approved" }) });

class EchoTool {
  execute(input) {
    return Promise.resolve({ text: "echo:" + input.text });
  }
}
applyClass(core.Tool({ name: "echo-tool", description: "Echoes text", input: EchoInput, output: EchoOutput, effect: "read-only" }), EchoTool);

class HelperAgent {}
applyClass(core.Agent({
  name: "helper-agent",
  description: "Calls echo tool",
  prompt: core.inline("Call echo-tool then reply."),
  model: "openai/gpt-4o-mini",
  maxTokens: 256,
  input: { request: AskDto },
  output: DoneDto,
  tools: [EchoTool],
}), HelperAgent);

class ConfirmExternalTask {}
applyClass(core.ExternalTask({
  name: "confirm-external-task",
  description: "Confirms",
  input: AskDto,
  output: DecisionDto,
  respondent: core.PauseRespondent.Owner,
  timeout: units.hours(1),
}), ConfirmExternalTask);

class ConfirmChannel {
  send() {
    return Promise.resolve(core.ChannelOutcome.awaitReply());
  }
}
applyClass(core.Channel({ name: "confirm-channel", description: "Waits for confirmation", target: ConfirmExternalTask, ttl: units.hours(1) }), ConfirmChannel);

class AppBudget { maxSpend() { return units.usd(1000); } }
applyClass(core.Budget({ name: "probe-app-budget", scope: core.BudgetScope.Application, period: core.BudgetPeriod.Day }), AppBudget);
class TenantBudget { maxSpend() { return units.usd(1000); } }
applyClass(core.Budget({ name: "probe-tenant-budget", scope: core.BudgetScope.Tenant, period: core.BudgetPeriod.Day }), TenantBudget);
class ExecBudget { maxSpend() { return units.usd(100); } }
applyClass(core.Budget({ name: "probe-exec-budget", scope: core.BudgetScope.Execution }), ExecBudget);
const PROBE_BUDGETS = [AppBudget, TenantBudget, ExecBudget];

class ToolWorkflowStart {}
applyClass(core.WorkflowStart({ name: "tool-workflow-start", input: AskDto }), ToolWorkflowStart);
class ToolWorkflowFinish {}
applyClass(core.WorkflowFinish({ name: "tool-workflow-finish", output: DoneDto }), ToolWorkflowFinish);
class ToolWorkflow {}
applyClass(core.Workflow({
  name: "tool-workflow",
  version: "0.0.1",
  historyTtl: units.days(1),
  runTtl: units.days(1),
  flow: [core.onStart(ToolWorkflowStart).toAgent(HelperAgent).toFinish(ToolWorkflowFinish)],
}), ToolWorkflow);

class PauseWorkflowStart {}
applyClass(core.WorkflowStart({ name: "pause-workflow-start", input: AskDto }), PauseWorkflowStart);
class PauseWorkflowFinish {}
applyClass(core.WorkflowFinish({ name: "pause-workflow-finish", output: DecisionDto }), PauseWorkflowFinish);
class PauseWorkflow {}
applyClass(core.Workflow({
  name: "pause-workflow",
  version: "0.0.1",
  historyTtl: units.days(1),
  runTtl: units.days(1),
  flow: [core.onStart(PauseWorkflowStart).toExternalTask(ConfirmExternalTask).toFinish(PauseWorkflowFinish)],
}), PauseWorkflow);

const workDir = mkdtempSync(join(tmpdir(), "agboss-warm-probe-"));
try {
  class ProbeDatabaseStorage {}
  applyClass(core.DatabaseStorage({
    name: "probe-database-storage",
    driver: core.SqliteDriver({ path: join(workDir, "probe.sqlite") }),
    auditLogTtl: units.hours(1),
    ledgerEntriesTtl: units.hours(1),
  }), ProbeDatabaseStorage);

  class ProbeMemoryApplication {}
  applyClass(core.Application({
    name: "probe-memory-application",
    version: "0.0.1",
    workflows: [ToolWorkflow, PauseWorkflow],
    channels: [ConfirmChannel],
    modelProvider: TestModelProvider,
    budgets: PROBE_BUDGETS,
  }), ProbeMemoryApplication);

  class ProbeSqliteApplication {}
  applyClass(core.Application({
    name: "probe-sqlite-application",
    version: "0.0.1",
    storage: { database: ProbeDatabaseStorage },
    workflows: [ToolWorkflow, PauseWorkflow],
    channels: [ConfirmChannel],
    modelProvider: TestModelProvider,
    budgets: PROBE_BUDGETS,
  }), ProbeSqliteApplication);

  const runBoth = async (App, options, label) => {
    const env = await TestEnvironment.of(App, options);
    const app = createTestApp(env);
    try {
      env.mockModel(HelperAgent).thenReturn(callTool(EchoTool, { text: "hi" }), replyWith(DoneDto, { text: "done" }));
      const toolOut = await app.execute(ToolWorkflowStart, { text: "hi" });
      if (toolOut.status !== core.ExecutionStatus.Finished) throw new Error(label + " tool status: " + toolOut.status);

      const paused = await app.execute(PauseWorkflowStart, { text: "wait" }, { threadId: "t-1", ownerId: "alice" });
      if (paused.status !== core.ExecutionStatus.Paused) throw new Error(label + " pause status: " + paused.status);
      const resumed = await app.resume({ pauseId: paused.pending[0].pauseId, decision: { approved: true } }, { ownerId: "alice" });
      if (resumed.status !== core.ExecutionStatus.Finished) throw new Error(label + " resume status: " + resumed.status);
    } finally {
      await env.close();
    }
  };

  await runBoth(ProbeMemoryApplication, {}, "memory");
  await runBoth(ProbeSqliteApplication, { storage: "listed" }, "sqlite");
} finally {
  rmSync(workDir, { recursive: true, force: true });
}

const late = [...loaded]
  .filter((url) => !warmed.has(url))
  .map((url) => url.slice(distUrl.length))
  .sort();
process.stdout.write(JSON.stringify({ late }));
`;

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("#1650: the warm-up of the first execution", () => {
  it("AC1: loads every module it names and leaves no load in flight", async () => {
    await warmExecution();

    expect(loadsInFlight()).toEqual([]);
  });

  it("AC1: names only modules that the core loads lazily, each once", () => {
    const lazy =
      lazyTargets().size > 0
        ? new Set([...lazyTargets()].map((t) => t.replace(/\.js$/, ".ts")))
        : new Set<string>();
    const named = warmList();

    expect(named.length).toBeGreaterThan(10);
    expect(new Set(named).size).toBe(named.length);
    expect(named.filter((path) => !lazy.has(path))).toEqual([]);
  });

  it("AC1: loads no core module after warmExecution() during assembly, agent tool call, or pause/resume on in-memory or SQLite", async () => {
    expect(existsSync(new URL("index.js", dist)), "build the package first: npm run build").toBe(
      true,
    );
    const probe = join(dir, "warm-probe.mjs");
    writeFileSync(probe, PROBE);

    // Node 22 warns that its SQLite is experimental
    const run = await runNode([
      "--disable-warning=ExperimentalWarning",
      probe,
      pathToFileURL(dist.pathname).href,
    ]);

    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    const { late } = JSON.parse(run.stdout) as { readonly late: readonly string[] };
    expect(late).toEqual([]);
  });
});
