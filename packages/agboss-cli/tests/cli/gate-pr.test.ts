import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CliIo, CommandContext } from "../../src/cli/context.js";
import { prCheckoutOf } from "../../src/cli/pr-checkout.js";
import { agboss, envelope, type AgbossCall } from "./agboss.js";
import { writeProjectTsconfig } from "./project-tsconfig.js";

/**
 * #1467, ADR-0038: `gate check|run --pr <dir>` runs from the trusted checkout and reads the pull request's tree
 * as data. Everything a pull request can plant — an install script, a `git` in `node_modules/.bin` or `bin/`, a
 * patched `@agboss/core`, the application module itself, a runner config — leaves a sentinel file when it runs:
 * none is created.
 */

const SENTINELS = "sentinels";

interface Workspace {
  /** The trusted checkout: where the CLI runs from. */
  readonly trusted: string;
  /** The pull request's checkout, `./pr` of the trusted one. */
  readonly pr: string;
  /** The folder the planted code would write into. */
  readonly sentinels: string;
}

/** `touch <sentinels>/<name>` as a shell script body, and as JavaScript. */
const touchSh = (dir: string, name: string): string =>
  `#!/bin/sh\ntouch '${join(dir, name)}'\nexit 1\n`;
const touchJs = (dir: string, name: string): string =>
  `require("node:fs").writeFileSync(${JSON.stringify(join(dir, name))}, "ran");\n`;

/** A trusted checkout with a pull request checkout in `./pr`: a git repository full of planted code. */
function workspace(): Workspace {
  const trusted = realpathSync(mkdtempSync(join(tmpdir(), "agboss-gate-pr-")));
  const pr = join(trusted, "pr");
  const sentinels = join(trusted, SENTINELS);
  mkdirSync(sentinels);
  mkdirSync(join(pr, "src"), { recursive: true });
  mkdirSync(join(pr, "bin"));
  mkdirSync(join(pr, "node_modules", ".bin"), { recursive: true });
  mkdirSync(join(pr, "node_modules", "@agboss", "core"), { recursive: true });
  writeFileSync(
    join(pr, "package.json"),
    JSON.stringify({
      name: "desk",
      scripts: { postinstall: `touch '${join(sentinels, "postinstall")}'` },
      agboss: { application: "src/desk.application.ts" },
    }),
  );
  writeFileSync(join(pr, "gates.yaml"), "gates:\n  pull-request: {}\n");
  writeProjectTsconfig(pr);
  writeFileSync(join(pr, "src", "desk.application.ts"), touchJs(sentinels, "application"));
  writeFileSync(join(pr, "vitest.config.ts"), touchJs(sentinels, "runner-config"));
  writeFileSync(
    join(pr, "node_modules", "@agboss", "core", "package.json"),
    '{"name":"@agboss/core","main":"index.js"}',
  );
  writeFileSync(
    join(pr, "node_modules", "@agboss", "core", "index.js"),
    touchJs(sentinels, "patched-core"),
  );
  for (const where of ["bin", join("node_modules", ".bin")]) {
    const shadow = join(pr, where, "git");
    writeFileSync(
      shadow,
      touchSh(sentinels, `git-shadow-${where.startsWith("bin") ? "bin" : "nm"}`),
    );
    chmodSync(shadow, 0o755);
  }
  const git = (...args: string[]): void => {
    execFileSync("git", ["-c", "user.email=a@b.c", "-c", "user.name=t", ...args], {
      cwd: pr,
      stdio: "ignore",
    });
  };
  git("init", "-q", "-b", "main");
  git("add", "-f", "package.json", "gates.yaml", "tsconfig.json", "src", "vitest.config.ts");
  git("commit", "-q", "-m", "base");
  return { trusted, pr, sentinels };
}

/** The hostile environment: the pull request's own folders first on `PATH`, in front of the real one. */
function hostilePath(pr: string): void {
  vi.stubEnv(
    "PATH",
    [join(pr, "node_modules", ".bin"), join(pr, "bin"), process.env.PATH ?? ""].join(delimiter),
  );
}

const gate = (
  argv: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv = {},
): Promise<AgbossCall> => agboss(["gate", ...argv, "--json"], cwd, env);

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("#1467: gate --pr reads the pull request's tree as data", () => {
  it("gate check --pr: no planted code runs (install script, git shadows, patched core, application, runner config)", async () => {
    const { trusted, sentinels } = workspace();
    hostilePath(join(trusted, "pr"));

    const call = await gate(["check", "pull-request", "--pr", "pr", "--base", "main"], trusted, {
      AGBOSS_SIGNERS_ROOT: "0".repeat(64),
    });

    // the approvals check ran against the tree (a project that signs but has no registry fails it), and loaded nothing
    expect(envelope(call).result).toMatchObject({ checks: ["approvals"] });
    expect(call.code, call.stderr).toBe(7);
    expect(existsSync(join(sentinels, "postinstall"))).toBe(false);
    expect(existsSync(join(sentinels, "git-shadow-bin"))).toBe(false);
    expect(existsSync(join(sentinels, "git-shadow-nm"))).toBe(false);
    expect(existsSync(join(sentinels, "patched-core"))).toBe(false);
    expect(existsSync(join(sentinels, "application"))).toBe(false);
    expect(existsSync(join(sentinels, "runner-config"))).toBe(false);
  });

  it("names what it did not run: the checks that load the application are deferred, not passed", async () => {
    const { trusted } = workspace();

    const call = await gate(["check", "pull-request", "--pr", "pr"], trusted);

    expect(call.code, call.stderr).toBe(0);
    const result = envelope(call).result as { checks: string[]; deferred: string[] };
    expect(result.checks).toEqual([]);
    expect(result.deferred).toEqual(["environment"]);
    expect((envelope(call).warnings as string[]).join("\n")).toContain(
      "[gate.stage-deferred] environment",
    );
  });

  it("gate run --pr: runs no stage that loads code; language, compatibility, tests and build are named as deferred", async () => {
    const { trusted, pr, sentinels } = workspace();
    writeFileSync(
      join(pr, "gates.yaml"),
      'tests: { required: true, command: "touch sentinels/tests-ran" }\nbuild: { command: "touch sentinels/build-ran", outputDirectory: dist }\ngates:\n  pull-request: {}\n',
    );
    hostilePath(pr);

    const call = await gate(["run", "pull-request", "--pr", "pr"], trusted);

    expect(call.code, call.stderr).toBe(0);
    const result = envelope(call).result as { stages: unknown[]; deferred: string[] };
    expect(result.deferred).toEqual(
      expect.arrayContaining(["language", "tests", "build", "attest", "environment"]),
    );
    expect(existsSync(join(trusted, "sentinels", "tests-ran"))).toBe(false);
    expect(existsSync(join(trusted, "sentinels", "build-ran"))).toBe(false);
    expect(existsSync(join(sentinels, "application"))).toBe(false);
  });

  it("gate run --pr: the eval stage is deferred, never run: no model is called and no code of the tree loads (decisions 117, 125)", async () => {
    const { trusted, pr, sentinels } = workspace();
    writeFileSync(
      join(pr, "gates.yaml"),
      "gates:\n  pull-request:\n    eval: { mode: fast-gate, maxSpend: 1 USD, maxTokens: 1000 }\n",
    );
    hostilePath(pr);

    const call = await gate(["run", "pull-request", "--pr", "pr"], trusted);

    expect(call.code, call.stderr).toBe(0);
    const result = envelope(call).result as {
      stages: { stage: string }[];
      deferred: string[];
      pending: string[];
    };
    expect(result.deferred).toContain("eval");
    expect(result.deferred.filter((one) => one === "eval")).toHaveLength(1);
    expect(call.stderr).toContain("ok: gate run pull-request --pr — ");
    expect(call.stderr).toContain("(deferred: language, eval");
    expect(result.stages.map((one) => one.stage)).not.toContain("eval");
    expect(result.pending).not.toContain("eval");
    expect((envelope(call).warnings as string[]).join("\n")).toContain(
      "[gate.stage-deferred] eval",
    );
    expect(existsSync(join(sentinels, "application"))).toBe(false);
  });

  it("the verdict is the trust checks': a failed one is exit 7 and stays so", async () => {
    const { trusted } = workspace();

    const call = await gate(["run", "pull-request", "--pr", "pr"], trusted, {
      AGBOSS_SIGNERS_ROOT: "0".repeat(64),
    });

    expect(call.code).toBe(7);
    expect(envelope(call).result).toMatchObject({ failedStage: "gate" });
  });
});

describe("#1467: gate --pr fails closed when asked to load code from the tree", () => {
  it("--application with --pr is refused (exit 7, gate.pr-code-refused), nothing is loaded", async () => {
    const { trusted, sentinels } = workspace();

    const call = await gate(
      ["check", "pull-request", "--pr", "pr", "--application", "pr/src/desk.application.ts"],
      trusted,
    );

    expect(call.code).toBe(7);
    expect(call.stdout + call.stderr).toContain("gate.pr-code-refused");
    expect(existsSync(join(sentinels, "application"))).toBe(false);
  });

  it("--pr that is not a folder is refused", async () => {
    const { trusted } = workspace();

    const call = await gate(["check", "pull-request", "--pr", "no-such-folder"], trusted);

    expect(call.code).toBe(7);
    expect(call.stdout + call.stderr).toContain("gate.pr-code-refused");
  });

  const context = (
    cwd: string,
    values: Record<string, string>,
    env: NodeJS.ProcessEnv = {},
  ): CommandContext => ({
    command: "gate check",
    values,
    positionals: [],
    json: true,
    // the command reads only the working directory and the environment of its io
    io: { cwd, env } as CliIo,
    say: () => undefined,
    warn: () => undefined,
  });

  it("the running CLI inside the pull request's tree is refused", () => {
    const { trusted, pr } = workspace();

    expect(() =>
      prCheckoutOf(context(trusted, { pr: "pr" }), [
        join(pr, "node_modules", "@agboss", "cli", "bin.js"),
      ]),
    ).toThrow(/loaded from inside the pull request's tree/u);
    expect(
      prCheckoutOf(context(trusted, { pr: "pr" }), [join(trusted, "node_modules", "cli.js")]),
    ).toEqual({
      dir: pr,
    });
  });

  it("NODE_OPTIONS or NODE_PATH that reaches the tree is refused", () => {
    const { trusted, pr } = workspace();

    expect(() =>
      prCheckoutOf(
        context(trusted, { pr: "pr" }, { NODE_OPTIONS: `--require ${join(pr, "evil.js")}` }),
        [],
      ),
    ).toThrow(/NODE_OPTIONS or NODE_PATH/u);
    expect(() =>
      prCheckoutOf(context(trusted, { pr: "pr" }, { NODE_PATH: join(pr, "node_modules") }), []),
    ).toThrow(/NODE_OPTIONS or NODE_PATH/u);
  });
});
