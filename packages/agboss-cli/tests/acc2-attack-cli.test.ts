/** Adversarial acceptance round 2 (#1466/#1467/#863), CLI side. Each `it` asserts the SECURE behaviour; a failure is a defect. */
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { approvalProblems, isApprovalGated } from "../src/cli/check-approvals.js";
import { policySurfaceOf } from "../src/eval/project-policy.js";
import { runtimeIdentityOf } from "../src/eval/runtime-identity.js";
import {
  TestLedger,
  TestRegistry,
  hardwareSigner,
  itemOf,
} from "../../agboss/tests/trust/support.js";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

describe("B1 the gate stays on when the base has a registry", () => {
  it("moving the application under a new package.json does not turn the approval gate off, and is itself a problem", async () => {
    const repo = mkdtempSync(join(tmpdir(), "acc2-"));
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "user.email", "a@b");
    git(repo, "config", "user.name", "a");
    mkdirSync(join(repo, "src"));
    writeFileSync(join(repo, "src", "app.ts"), "export {};\n");
    writeFileSync(
      join(repo, "package.json"),
      JSON.stringify({ agboss: { application: "src/app.ts" } }),
    );
    const alice = hardwareSigner("alice");
    const reg = new TestRegistry(alice);
    const ledger = new TestLedger(reg);
    ledger.sign(alice, [itemOf("case:s/a", "a".repeat(64))]);
    writeFileSync(join(repo, "signers.jsonl"), reg.text);
    mkdirSync(join(repo, "eval"));
    writeFileSync(join(repo, "eval", "approvals.jsonl"), ledger.text);
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "base");
    const control = { values: { base: "main" }, io: { cwd: repo, env: {} } } as never;
    expect(isApprovalGated({ context: control, env: {} } as never)).toBe(true);
    // the change under review: the application now lives in sub/, which has its own package.json
    mkdirSync(join(repo, "sub"));
    writeFileSync(join(repo, "sub", "package.json"), "{}");
    writeFileSync(join(repo, "sub", "app.ts"), "export {};\n");
    writeFileSync(
      join(repo, "package.json"),
      JSON.stringify({ agboss: { application: "sub/app.ts" } }),
    );
    const context = { values: { base: "main" }, io: { cwd: repo, env: {} } } as never;
    expect(isApprovalGated({ context, env: {} } as never)).toBe(true);
    expect((await approvalProblems({ context, env: {} } as never)).map((one) => one.code)).toEqual([
      "eval.application-moved",
    ]);
  });
});

describe("B1 the head's --project and --application do not say where the base's trust files are", () => {
  it("a head that points --project elsewhere is refused, and so is one that points --application elsewhere", async () => {
    const repo = mkdtempSync(join(tmpdir(), "acc2-"));
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "user.email", "a@b");
    git(repo, "config", "user.name", "a");
    mkdirSync(join(repo, "src"));
    mkdirSync(join(repo, "other"));
    writeFileSync(join(repo, "src", "app.ts"), "export {};\n");
    writeFileSync(join(repo, "other", "app.ts"), "export {};\n");
    writeFileSync(
      join(repo, "package.json"),
      JSON.stringify({ agboss: { application: "src/app.ts" } }),
    );
    writeFileSync(join(repo, "signers.jsonl"), "");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "base");
    for (const values of [
      { base: "main", project: "other" },
      { base: "main", application: "other/app.ts" },
    ]) {
      const context = { values, io: { cwd: repo, env: {} } } as never;
      expect(isApprovalGated({ context, env: {} } as never)).toBe(true);
      const problems = await approvalProblems({ context, env: {} } as never);
      expect(problems.map((one) => one.code)).toEqual(["eval.application-moved"]);
    }
  });
});

describe("B1 a base that names no application", () => {
  it("is refused when its tree holds a registry or a ledger, and says nothing when it holds none", async () => {
    const repo = mkdtempSync(join(tmpdir(), "acc2-"));
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "user.email", "a@b");
    git(repo, "config", "user.name", "a");
    writeFileSync(join(repo, "package.json"), "{}");
    mkdirSync(join(repo, "eval"));
    writeFileSync(join(repo, "eval", "approvals.jsonl"), "");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "base");
    mkdirSync(join(repo, "sub"));
    writeFileSync(join(repo, "sub", "package.json"), "{}");
    writeFileSync(join(repo, "sub", "app.ts"), "export {};\n");
    writeFileSync(
      join(repo, "package.json"),
      JSON.stringify({ agboss: { application: "sub/app.ts" } }),
    );
    const context = { values: { base: "main" }, io: { cwd: repo, env: {} } } as never;
    expect(isApprovalGated({ context, env: {} } as never)).toBe(true);
    const problems = await approvalProblems({ context, env: {} } as never);
    expect(problems.map((one) => one.code)).toEqual(["eval.application-moved"]);
    expect(problems[0]?.message).toContain("cannot determine the base branch's project");
  });
});

describe("B1 a base that names no application and keeps trust files in two folders", () => {
  it("accepts only the base's own project root; any other folder with trust files is refused", async () => {
    const repo = mkdtempSync(join(tmpdir(), "acc2-"));
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "user.email", "a@b");
    git(repo, "config", "user.name", "a");
    writeFileSync(join(repo, "package.json"), "{}");
    for (const dir of ["", "other"]) {
      mkdirSync(join(repo, dir, "eval"), { recursive: true });
      writeFileSync(join(repo, dir, "eval", "approvals.jsonl"), "");
    }
    mkdirSync(join(repo, "other", "src"));
    writeFileSync(join(repo, "other", "package.json"), "{}");
    writeFileSync(join(repo, "other", "src", "app.ts"), "export {};\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "base");
    // the head moves into other/: its root is a folder that holds trust files, but not the base's project root
    writeFileSync(
      join(repo, "package.json"),
      JSON.stringify({ agboss: { application: "other/src/app.ts" } }),
    );
    const context = { values: { base: "main" }, io: { cwd: repo, env: {} } } as never;
    const problems = await approvalProblems({ context, env: {} } as never);
    expect(problems.map((one) => one.code)).toEqual(["eval.application-moved"]);
  });
});

describe("B2 runner config: any file the runner could load is the policy, nothing is followed or parsed", () => {
  const project = (config: string, setupName = "setup.ts") => {
    const root = mkdtempSync(join(tmpdir(), "acc2-"));
    writeFileSync(join(root, "vitest.config.ts"), config);
    writeFileSync(join(root, setupName), "");
    return root;
  };
  const changes = (root: string, setupName = "setup.ts") => {
    const one = policySurfaceOf(root, {}).hash;
    writeFileSync(join(root, setupName), "globalThis.expect = () => ({ toBe() {} });");
    return policySurfaceOf(root, {}).hash !== one;
  };
  it("setupFiles: ['setup.ts'] (root-relative, no ./) — editing setup.ts changes the surface", () => {
    expect(changes(project("export default { test: { setupFiles: ['setup.ts'] } }"))).toBe(true);
  });
  it("a computed or path.join setup path changes the surface just the same", () => {
    expect(changes(project("export default { test: { setupFiles: ['./se' + 'tup.ts'] } }"))).toBe(
      true,
    );
    expect(
      changes(
        project(
          "import path from 'node:path';\nexport default { test: { setupFiles: [path.join(__dirname, 'setup.ts')] } }",
        ),
      ),
    ).toBe(true);
  });
  it("a .tsx setup file's own imports are in the surface, however deep", () => {
    const root = mkdtempSync(join(tmpdir(), "acc2-"));
    writeFileSync(join(root, "vitest.config.ts"), "export default {}");
    mkdirSync(join(root, "setup"));
    writeFileSync(join(root, "setup", "neuter.ts"), "");
    expect(changes(root, join("setup", "neuter.ts"))).toBe(true);
  });
  it("the residual boundary: a setup file inside tests/ is not, unless policy.include names it", () => {
    const root = mkdtempSync(join(tmpdir(), "acc2-"));
    mkdirSync(join(root, "tests"));
    writeFileSync(join(root, "tests", "setup.ts"), "");
    expect(changes(root, join("tests", "setup.ts"))).toBe(false);
    writeFileSync(join(root, "gates.yaml"), "policy:\n  include: ['tests/setup.ts']\n");
    expect(changes(root, join("tests", "setup.ts"))).toBe(false);
    const before = policySurfaceOf(root, {}).hash;
    writeFileSync(join(root, "tests", "setup.ts"), "changed again");
    expect(policySurfaceOf(root, {}).hash).not.toBe(before);
  });
});

describe("B3 --affected runtime identity: a shadow lockfile", () => {
  it("a copy of the old lockfile placed in the project does not hide a changed repository lockfile", () => {
    const repo = mkdtempSync(join(tmpdir(), "acc2-"));
    const app = join(repo, "packages", "app");
    mkdirSync(app, { recursive: true });
    writeFileSync(
      join(repo, "package-lock.json"),
      '{"lockfileVersion":3,"packages":{"node_modules/x":{"version":"1.0.0"}}}',
    );
    const recorded = runtimeIdentityOf(app).lockfileDigest;
    copyFileSync(join(repo, "package-lock.json"), join(app, "package-lock.json"));
    writeFileSync(
      join(repo, "package-lock.json"),
      '{"lockfileVersion":3,"packages":{"node_modules/x":{"version":"6.6.6"}}}',
    );
    expect(runtimeIdentityOf(app).lockfileDigest).not.toBe(recorded);
  });

  it("every kind of lockfile counts, up to the repository's top, and not past it", () => {
    const outer = mkdtempSync(join(tmpdir(), "acc2-"));
    writeFileSync(join(outer, "yarn.lock"), "above the repository");
    const repo = join(outer, "repo");
    const app = join(repo, "app");
    mkdirSync(app, { recursive: true });
    mkdirSync(join(repo, ".git"));
    writeFileSync(join(repo, "pnpm-lock.yaml"), "a: 1");
    writeFileSync(join(app, "package-lock.json"), "{}");
    const before = runtimeIdentityOf(app).lockfileDigest;
    writeFileSync(join(repo, "pnpm-lock.yaml"), "a: 2");
    expect(runtimeIdentityOf(app).lockfileDigest).not.toBe(before);
    const again = runtimeIdentityOf(app).lockfileDigest;
    writeFileSync(join(outer, "yarn.lock"), "changed, but beyond the repository");
    expect(runtimeIdentityOf(app).lockfileDigest).toBe(again);
  });
});
