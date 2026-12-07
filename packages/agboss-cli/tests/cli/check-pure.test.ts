/**
 * #1464 AC1 and AC6: `agboss check` is a pure function of the source — the same verdict, the same
 * report and the same warnings whatever the machine says: no process variable, no `.env`, no git, no
 * network, no skills written. The other layers read what this one must not.
 */
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, expectTypeOf, it } from "vitest";
import { checkCommandOf, type PassOptions } from "../../src/cli/dev.js";
import { agboss, fixture } from "./agboss.js";

const NEEDS = fixture("cli/env-needs.application.ts");
const FUSSY = new URL(
  "../../../agboss/tests/environments/fixtures/profile-env/fussy.application.ts",
  import.meta.url,
).pathname;

/** A project root: the language runs in it and must write nothing but the types. */
function project(): string {
  const root = mkdtempSync(join(tmpdir(), "agboss-pure-"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "desk", agboss: {} }));
  return root;
}

describe("AC1: agboss check is the same on every machine", () => {
  it("no variable of the process changes its output, its report or its exit code", async () => {
    const bare = await agboss(["check", "--application", NEEDS, "--json"], project(), {});
    const loaded = await agboss(["check", "--application", NEEDS, "--json"], project(), {
      ENV_NEEDS_URL: "https://needs.example",
      ENV_NEEDS_KEY: "needs-secret-value",
      CI: "true",
      HOME: "/nowhere",
    });

    expect(loaded.code).toBe(bare.code);
    expect(loaded.stdout).toBe(bare.stdout);
    expect(loaded.stderr).toBe(bare.stderr);
  });

  it("the project's .env is not read", async () => {
    const root = project();
    writeFileSync(join(root, ".env"), "ENV_NEEDS_URL=https://dotenv.example\n");

    const call = await agboss(["check", "--application", NEEDS, "--json"], root, {});
    const clean = await agboss(["check", "--application", NEEDS, "--json"], project(), {});

    expect(call.stdout).toBe(clean.stdout);
    expect(call.stdout).not.toContain("dotenv.example");
  });

  it("a component that fails only on a placeholder is no problem of the language", async () => {
    const call = await agboss(["check", "--application", FUSSY, "--json"], project(), {});

    expect(call.code, call.stderr).toBe(0);
  });

  it("it writes no skills: only agboss check --sync-only does", async () => {
    const root = project();

    const checked = await agboss(["check", "--application", NEEDS], root);

    expect(checked.code, checked.stderr).toBe(0);
    expect(existsSync(join(root, ".agents"))).toBe(false);
    expect(existsSync(join(root, ".claude"))).toBe(false);
  });
});

describe("AC6: there is no --strict, and strictness is not a flag", () => {
  it("agboss check and agboss dev reject --strict as an unknown option, exit 2", async () => {
    for (const command of ["check", "dev"]) {
      const call = await agboss([command, "--strict", "--application", NEEDS], project());

      expect(call.code, command).toBe(2);
      expect(call.stderr, command).toContain(
        `unknown option --strict — see agboss help ${command}`,
      );
    }
  });

  it("the dev pass takes no strict, in type and in runtime", () => {
    // @ts-expect-error `strict` is gone from a pass: the language has one verdict (#1464)
    const pass: PassOptions = { file: "/a.ts", profile: undefined, strict: true };
    const line = checkCommandOf({ execArgv: [], script: "/cli/main.ts" }, pass);

    expectTypeOf(pass).toExtend<PassOptions>();
    expect(line.args).not.toContain("--strict");
  });
});

describe("agboss check --sync-only", () => {
  it("writes the project's skills and checks nothing", async () => {
    const root = project();
    mkdirSync(join(root, "src"));

    const call = await agboss(["check", "--sync-only", "--application", NEEDS, "--json"], root, {});

    expect(call.code, call.stderr).toBe(0);
    expect(existsSync(join(root, ".agents", "skills", "agboss"))).toBe(true);
    const result = JSON.parse(call.stdout) as { result: Record<string, unknown> };
    expect(result.result).toHaveProperty("skills");
    expect(result.result).not.toHaveProperty("problems");
  });

  it("a project that does not load yet is no failure: the skills still sync", async () => {
    const root = project();

    const call = await agboss(["check", "--sync-only", "--json"], root, {});

    expect(call.code, call.stderr).toBe(0);
    expect(existsSync(join(root, ".agents", "skills", "agboss"))).toBe(true);
    expect((JSON.parse(call.stdout) as { warnings: string[] }).warnings[0]).toContain(
      "types not written",
    );
  });
});
