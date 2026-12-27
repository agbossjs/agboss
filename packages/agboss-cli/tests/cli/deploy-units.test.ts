import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DeploySeverity,
  DeployTarget,
  type DeployFacts,
  type DeployProblem,
} from "@agboss/core/internal";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { CommandContext, CliIo, OptionValues } from "../../src/cli/context.js";
import { DEPLOY_COMMAND } from "../../src/cli/deploy-commands.js";
import { CliError } from "../../src/cli/errors.js";
import { deployRequestOf, workloadsOption } from "../../src/cli/deploy-options.js";

const coreInternal =
  await vi.importActual<typeof import("@agboss/core/internal")>("@agboss/core/internal");
const cliApp = await vi.importActual<typeof import("../../src/cli/cli-application.js")>(
  "../../src/cli/cli-application.js",
);

const mockCheckBuildAtStart = vi.fn<typeof coreInternal.checkBuildAtStart>();
const mockBuildRefusalOf = vi.fn<typeof coreInternal.buildRefusalOf>();
const mockCheckDeployment = vi.fn<typeof coreInternal.checkDeployment>();
const mockReadDeployment = vi.fn<typeof coreInternal.readDeployment>();
const mockDeployFactsOf = vi.fn<typeof coreInternal.deployFactsOf>();
const mockLoadCliApplication = vi.fn<typeof cliApp.loadCliApplication>();
const mockAssembleApplication = vi.fn<typeof cliApp.assembleApplication>();
const mockReaddirSync = vi.fn<(path: string) => string[]>();

vi.mock("@agboss/core/internal", async () => {
  const actual =
    await vi.importActual<typeof import("@agboss/core/internal")>("@agboss/core/internal");
  return {
    ...actual,
    checkBuildAtStart: (...args: Parameters<typeof actual.checkBuildAtStart>) =>
      mockCheckBuildAtStart(...args),
    buildRefusalOf: (...args: Parameters<typeof actual.buildRefusalOf>) =>
      mockBuildRefusalOf(...args),
    checkDeployment: (...args: Parameters<typeof actual.checkDeployment>) =>
      mockCheckDeployment(...args),
    readDeployment: (...args: Parameters<typeof actual.readDeployment>) =>
      mockReadDeployment(...args),
    deployFactsOf: (...args: Parameters<typeof actual.deployFactsOf>) => mockDeployFactsOf(...args),
  };
});

vi.mock("../../src/cli/cli-application.js", async () => {
  const actual = await vi.importActual<typeof import("../../src/cli/cli-application.js")>(
    "../../src/cli/cli-application.js",
  );
  return {
    ...actual,
    loadCliApplication: (...args: Parameters<typeof actual.loadCliApplication>) =>
      mockLoadCliApplication(...args),
    assembleApplication: (...args: Parameters<typeof actual.assembleApplication>) =>
      mockAssembleApplication(...args),
  };
});

vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  return {
    ...actual,
    readdirSync: (...args: Parameters<typeof actual.readdirSync>) =>
      mockReaddirSync.getMockImplementation() === undefined
        ? actual.readdirSync(...args)
        : mockReaddirSync(String(args[0])),
  };
});

const { deploymentVerdict, handle } = await import("../../src/deploy.js");
const { manifestsAt } = await import("../../src/cli/deploy-files.js");

afterEach(() => {
  mockCheckBuildAtStart.mockReset();
  mockBuildRefusalOf.mockReset();
  mockCheckDeployment.mockReset();
  mockReadDeployment.mockReset();
  mockDeployFactsOf.mockReset();
  mockLoadCliApplication.mockReset();
  mockAssembleApplication.mockReset();
  mockReaddirSync.mockReset();
});

function contextOf(values: OptionValues = {}, positionals: readonly string[] = []) {
  const said: string[] = [];
  const warned: string[] = [];
  const io = asFixture<CliIo>({
    cwd: process.cwd(),
    env: {},
    stdinIsTTY: false,
    stdout: { write: () => true },
    stderr: { write: () => true },
  });
  const context = asFixture<CommandContext>({
    command: "deploy check",
    values,
    positionals,
    io,
    say: (line: string) => said.push(line),
    warn: (line: string) => warned.push(line),
  });
  return { context, said, warned };
}

const baseFacts = (overrides: Partial<DeployFacts> = {}): DeployFacts =>
  asFixture<DeployFacts>({
    name: "unit-app",
    version: "1.0.0",
    backend: "postgres",
    drainTimeoutMs: 10_000,
    shutdownTimeoutMs: 5_000,
    poolSize: 8,
    scaleToZero: false,
    ...overrides,
  });

const stubAppLoad = () => {
  mockLoadCliApplication.mockResolvedValue(
    asFixture<Awaited<ReturnType<typeof cliApp.loadCliApplication>>>({
      path: { file: "/app/src/main.ts" },
    }),
  );
  mockAssembleApplication.mockResolvedValue(
    asFixture<Awaited<ReturnType<typeof cliApp.assembleApplication>>>({
      name: "unit-app",
      version: "1.0.0",
    }),
  );
};

describe("DEPLOY_COMMAND specification", () => {
  it("exposes exact top-level metadata", () => {
    expect(DEPLOY_COMMAND.category).toBe("Runtime & Operations");
    expect(DEPLOY_COMMAND.usage).toBe("agboss deploy <generate|helm|check> [options]");
    expect(DEPLOY_COMMAND.positionals).toBe("generate | helm | check");
    expect(DEPLOY_COMMAND.options).toEqual([]);
  });

  it("exposes exact generate, helm, and check subcommand metadata and options", () => {
    const generate = DEPLOY_COMMAND.subcommands?.generate;
    const helm = DEPLOY_COMMAND.subcommands?.helm;
    const check = DEPLOY_COMMAND.subcommands?.check;

    expect(generate).toMatchObject({
      summary: "write the manifests of the application for --target, the same bytes on every run",
      usage:
        "agboss deploy generate --target <kubernetes|cloud-run|ecs> [--topology <unified|split>] [--with-api] [--min-replicas <n>] [--max-replicas <n>] [--max-db-connections <n>] [--image <ref>] [--drain-timeout <seconds>] [--keda] [--output <dir>] [--force] [--profile <list>] [--application <path>] [--json]",
      layer: "language",
      cost: "free",
      network: "offline",
      mutates: "writes-repo",
      interactive: "headless",
      seeAlso: ["agboss deploy check <path>", "agboss db migrate --online-only"],
    });
    expect(generate?.options).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "target",
          value: "<platform>",
          help: "kubernetes, cloud-run or ecs",
          required: true,
          choices: ["kubernetes", "cloud-run", "ecs"],
        }),
        expect.objectContaining({
          name: "topology",
          value: "<topology>",
          choices: ["unified", "split"],
          default: "unified",
        }),
        expect.objectContaining({
          name: "with-api",
          help: "with --topology split: also an api workload, for callers that wait for the answer (execute, resume)",
        }),
        expect.objectContaining({
          name: "min-replicas",
          value: "<n>",
          help: "replicas at rest (default 1)",
        }),
        expect.objectContaining({
          name: "max-replicas",
          value: "<n>",
          help: "replicas at the most (default 4; 1 for SQLite)",
        }),
        expect.objectContaining({
          name: "max-db-connections",
          value: "<n>",
          help: "the database's max_connections: the pools of every replica at its most, and the migration's or those an update adds, must stay under it",
        }),
        expect.objectContaining({
          name: "image",
          value: "<ref>",
          help: "the container image (default <application>:<version>)",
        }),
        expect.objectContaining({
          name: "output",
          value: "<dir>",
          help: "where to write the files (created when missing); without it they are printed",
        }),
        expect.objectContaining({
          name: "keda",
          help: "Kubernetes: also write a KEDA ScaledObject that wakes the workers with the wake query of the application's database",
        }),
        expect.objectContaining({
          name: "force",
          help: "overwrite files that exist and differ",
        }),
      ]),
    );

    expect(helm).toMatchObject({
      summary: "write a Helm v2 chart for the application, the same bytes on every run",
      usage:
        "agboss deploy helm [--topology <unified|split>] [--with-api] [--min-replicas <n>] [--max-replicas <n>] [--max-db-connections <n>] [--image <ref>] [--drain-timeout <seconds>] [--keda] [--output <dir>] [--force] [--profile <list>] [--application <path>] [--json]",
      layer: "language",
      cost: "free",
      network: "offline",
      mutates: "writes-repo",
      interactive: "headless",
      seeAlso: ["agboss deploy generate --target kubernetes", "agboss deploy check <path>"],
    });
    expect(helm?.options).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "topology",
          value: "<topology>",
          choices: ["unified", "split"],
          default: "unified",
        }),
        expect.objectContaining({
          name: "with-api",
          help: "with --topology split: also an api workload, for callers that wait for the answer (execute, resume)",
        }),
        expect.objectContaining({
          name: "min-replicas",
          value: "<n>",
          help: "replicas at rest (default 1)",
        }),
        expect.objectContaining({
          name: "max-replicas",
          value: "<n>",
          help: "replicas at the most (default 4; 1 for SQLite)",
        }),
        expect.objectContaining({
          name: "image",
          value: "<ref>",
          help: "the container image (default <application>:<version>)",
        }),
        expect.objectContaining({
          name: "output",
          value: "<dir>",
          help: "where to write the chart directory (created when missing); without it the files are printed",
        }),
        expect.objectContaining({
          name: "keda",
          help: "also write a KEDA ScaledObject that wakes the workers with the wake query of the application's database",
        }),
        expect.objectContaining({
          name: "force",
          help: "overwrite files that exist and differ",
        }),
      ]),
    );

    expect(check).toMatchObject({
      summary:
        "check the manifests offline: stop time, probes, SQLite and its volume, Cloud Run billing, scale to zero, connection budget",
      usage:
        "agboss deploy check <path> [--workload <list>] [--max-db-connections <n>] [--drain-timeout <seconds>] [--profile <list>] [--application <path>] [--json]",
      positionals: "<path>",
      layer: "language",
      cost: "free",
      network: "offline",
      mutates: "read-only",
      interactive: "headless",
      seeAlso: ["agboss deploy generate --target <platform>", "agboss check --deployment <path>"],
    });
  });
});

describe("deploy-options and deploy-files units", () => {
  it("workloadsOption trims and drops empty names", () => {
    expect(workloadsOption(contextOf({ workload: " web , , worker " }).context)).toEqual([
      "web",
      "worker",
    ]);
    expect(workloadsOption(contextOf().context)).toEqual([]);
  });

  it("deployRequestOf rejects unknown --target with all supported platforms listed", () => {
    const { context } = contextOf({ target: "nomad" });
    expect(() => deployRequestOf(context, baseFacts())).toThrowError(
      new CliError(
        "usage",
        "usage.option-value",
        'option --target is one of kubernetes, cloud-run, ecs — not "nomad" — see agboss help deploy check',
      ),
    );
  });

  it("deployRequestOf reads --image and defaults topology to unified", () => {
    const { context } = contextOf({ target: "kubernetes", image: "ghcr.io/org/app:v9" });
    const req = deployRequestOf(context, baseFacts());
    expect(req.target).toBe(DeployTarget.Kubernetes);
    expect(req.topology).toBe("unified");
    expect(req.image).toBe("ghcr.io/org/app:v9");
  });

  it("manifestsAt sorts folder entries lexicographically", () => {
    const dir = mkdtempSync(join(tmpdir(), "agboss-deploy-sort-"));
    writeFileSync(join(dir, "a.yaml"), "kind: ConfigMap\n");
    writeFileSync(join(dir, "z.yaml"), "kind: ConfigMap\n");
    mockReaddirSync.mockImplementation(() => ["z.yaml", "a.yaml"]);
    const { context } = contextOf();
    const { files } = manifestsAt(context, dir);
    expect(files.map((file) => file.path)).toEqual([join(dir, "a.yaml"), join(dir, "z.yaml")]);
  });
});

describe("deploy.ts assembly, build refusal, and verdict units", () => {
  it("passes profile and withoutSecrets: true, warns on build refusal, and rethrows unknown build errors", async () => {
    stubAppLoad();
    mockDeployFactsOf.mockReturnValue(baseFacts({ backend: undefined }));
    mockCheckBuildAtStart.mockRejectedValueOnce(new Error("unattested"));
    mockBuildRefusalOf.mockReturnValueOnce("no signature");
    const dir = mkdtempSync(join(tmpdir(), "agboss-deploy-unit-"));
    writeFileSync(join(dir, "app.yaml"), "kind: ConfigMap\n");
    mockReadDeployment.mockReturnValueOnce({ units: [], problems: [] });
    mockCheckDeployment.mockReturnValueOnce([]);

    const { context, warned } = contextOf({ profile: "prod" });
    const outcome = await deploymentVerdict(context, dir);

    expect(mockAssembleApplication).toHaveBeenCalledWith(context, expect.anything(), "prod", {
      withoutSecrets: true,
    });
    expect(mockDeployFactsOf).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ build: undefined }),
    );
    expect(warned).toEqual([
      "the build is not known, and the wake query of KEDA names none: no signature",
    ]);
    expect(outcome.result).toMatchObject({ connectionBudget: "not-needed", verdict: "agrees" });

    stubAppLoad();
    const boom = new Error("unexpected");
    mockCheckBuildAtStart.mockRejectedValueOnce(boom);
    mockBuildRefusalOf.mockReturnValueOnce(undefined);
    await expect(deploymentVerdict(contextOf().context, dir)).rejects.toBe(boom);
  });

  it("prints only errors as plain lines, unverified with prefix, warnings only in warnings, and marks verdict unverified", async () => {
    stubAppLoad();
    mockDeployFactsOf.mockReturnValue(baseFacts({ backend: "postgres" }));
    mockCheckBuildAtStart.mockImplementationOnce(() =>
      Promise.resolve(asFixture<Awaited<ReturnType<typeof coreInternal.checkBuildAtStart>>>({})),
    );
    const dir = mkdtempSync(join(tmpdir(), "agboss-deploy-mixed-"));
    writeFileSync(join(dir, "app.yaml"), "kind: ConfigMap\n");

    const problems: DeployProblem[] = [
      {
        code: "deploy.warning-sample",
        severity: DeploySeverity.Warning,
        file: "app.yaml",
        message: "just a note",
      },
      {
        code: "deploy.grace-not-verified",
        severity: DeploySeverity.Unverified,
        file: "app.yaml",
        message: "cannot prove grace",
      },
    ];
    mockReadDeployment.mockReturnValueOnce({ units: [], problems: [] });
    mockCheckDeployment.mockReturnValueOnce(problems);
    const mixed = contextOf({ "max-db-connections": "50" });
    const mixedOutcome = await deploymentVerdict(mixed.context, dir);

    expect(mixedOutcome.result).toMatchObject({
      verdict: "unverified",
      connectionBudget: "checked",
    });
    expect(mixedOutcome.warnings).toEqual(["[deploy.warning-sample] just a note"]);
    expect(mixed.said).toContain(
      "not verified: app.yaml: [deploy.grace-not-verified] cannot prove grace",
    );
    expect(mixed.said.some((line) => line.includes("just a note"))).toBe(false);
  });

  it("sayProblems separates error, unverified, and warning lines, and handle checks missing path", async () => {
    stubAppLoad();
    mockDeployFactsOf.mockReturnValue(baseFacts({ backend: "postgres" }));
    mockCheckBuildAtStart.mockImplementationOnce(() =>
      Promise.resolve(asFixture<Awaited<ReturnType<typeof coreInternal.checkBuildAtStart>>>({})),
    );
    const dir = mkdtempSync(join(tmpdir(), "agboss-deploy-err-"));
    writeFileSync(join(dir, "app.yaml"), "kind: ConfigMap\n");
    mockReadDeployment.mockReturnValueOnce({ units: [], problems: [] });
    mockCheckDeployment.mockReturnValueOnce([
      {
        code: "deploy.warning-sample",
        severity: DeploySeverity.Warning,
        file: "app.yaml",
        message: "only warn",
      },
      {
        code: "deploy.grace-period-too-short",
        severity: DeploySeverity.Error,
        file: "app.yaml",
        message: "too short",
      },
      {
        code: "deploy.grace-not-verified",
        severity: DeploySeverity.Unverified,
        file: "app.yaml",
        message: "unverified grace",
      },
    ]);
    const { context, said } = contextOf({}, ["check", dir]);
    const outcome = await handle(context);

    expect(outcome.result).toMatchObject({ verdict: "broken", connectionBudget: "not-checked" });
    expect(said[0]).toBe("[deploy.grace-period-too-short] too short");
    expect(said[1]).toBe("not verified: app.yaml: [deploy.grace-not-verified] unverified grace");
    expect(said.some((line) => line.includes("only warn"))).toBe(false);
    expect(
      said.some((line) => line.includes("not verified: app.yaml: [deploy.grace-period-too-short]")),
    ).toBe(false);
  });
});
