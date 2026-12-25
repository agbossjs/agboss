/**
 * #1612 AC3 — what `agboss observability` asks of the application: the profile it was given, none of the secrets of a
 * running instance (it only reads what the application declares), and the datasource it was given, for either subcommand.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const assembled = { workflows: [] };
const mocks = vi.hoisted(() => ({
  loadCliApplication: vi.fn(),
  assembleApplication: vi.fn(),
}));
vi.mock("../../src/cli/cli-application.js", () => mocks);
vi.mock("@agboss/core/internal", async (original) => ({
  ...(await original<typeof import("@agboss/core/internal")>()),
  observabilityFactsOf: () => ({
    applicationName: "mocked-application",
    applicationVersion: "3.1.4",
    workflows: [],
    providers: [],
    models: [],
    rags: [],
    channels: [],
    schedules: [],
  }),
}));

const { handle } = await import("../../src/observability.js");

const loaded = { application: "loaded" };
beforeEach(() => {
  mocks.loadCliApplication.mockReset().mockResolvedValue(loaded);
  mocks.assembleApplication.mockReset().mockResolvedValue(assembled);
});

const contextOf = (sub: string, values: Record<string, unknown>) => {
  const said: string[] = [];
  const context = {
    command: "observability",
    values,
    positionals: [sub],
    json: false,
    io: { cwd: tmpdir() },
    say: (line: string) => said.push(line),
    warn: () => undefined,
  } as never;
  return { context, said };
};

describe("#1612 AC3: the application agboss observability reads", () => {
  it("is assembled under the profile given, with none of a running instance's secrets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agboss-observability-assembly-"));
    const { context } = contextOf("generate", { "out-dir": dir, profile: "staging" });

    await handle(context);

    expect(mocks.loadCliApplication).toHaveBeenCalledWith(context);
    expect(mocks.assembleApplication).toHaveBeenCalledExactlyOnceWith(context, loaded, "staging", {
      withoutSecrets: true,
    });
  });

  it("a generate writes the datasource given, and a check reads the same: with it the artifacts match, with another it names the fix with that one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agboss-observability-assembly-"));
    const generated = contextOf("generate", { "out-dir": dir, "prometheus-datasource": "prom-9" });
    await handle(generated.context);

    const same = await handle(
      contextOf("check", { dir, "prometheus-datasource": "prom-9" }).context,
    );
    const other = await handle(
      contextOf("check", { dir, "prometheus-datasource": "prom-8" }).context,
    );
    const none = await handle(contextOf("check", { dir }).context);

    expect(same.failure).toBeUndefined();
    expect(same.result).toEqual({ dir, problems: [] });
    expect(other.failure?.code).toBe("observability.artifact-drift");
    expect(other.failure?.advice.nextCommand).toBe(
      `agboss observability generate --out-dir ${dir} --force --prometheus-datasource prom-8`,
    );
    expect(none.failure?.advice.nextCommand).toBe(
      `agboss observability generate --out-dir ${dir} --force`,
    );
  });
});
