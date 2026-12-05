/**
 * #1324b (review 1426), #1464: the placeholder mode is check's, describe's and the gate's alone, a
 * tool or a service on `deps: [appEnv]` is really built by them, a profile's `configureEnv` counts as
 * set for the project gate (`agboss gate check` reads the process; `agboss check` never does), and
 * `rag index` (a real run) fails on an unset variable and reads the profile's.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agboss, envelope, fixture, type AgbossCall } from "../cli/agboss.js";

/** `agboss gate check pull-request` in a project of its own, with the given process variables. */
const gateCheck = (
  application: string,
  env: NodeJS.ProcessEnv,
  ...more: readonly string[]
): Promise<AgbossCall> =>
  agboss(
    ["gate", "check", "pull-request", "--application", application, "--json", ...more],
    mkdtempSync(join(tmpdir(), "agboss-gate-env-")),
    env,
  );

const PING = new URL(
  "../../../agboss/tests/environments/fixtures/profile-env/profile-env.application.ts",
  import.meta.url,
).pathname;
const FUSSY = PING.replace("profile-env.application.ts", "fussy.application.ts");
const RAG = fixture("cli/env-rag/env-rag.application.ts");

const problemsOf = (call: AgbossCall): string =>
  JSON.stringify((envelope(call).result as { problems: unknown }).problems);

describe("check and describe build a tool on deps: [appEnv] with nothing set", () => {
  it("check exits 0 and describe exits 0 with no variable set", async () => {
    const check = await agboss(["check", "--application", PING, "--json"], process.cwd(), {});
    const described = await agboss(["describe", "--application", PING], process.cwd(), {});

    expect(problemsOf(check)).not.toContain("environment.");
    expect(check.code, check.stderr).toBe(0);
    expect(described.code, described.stderr).toBe(0);
    expect(described.stdout).toContain("ping-tool");
  });

  it("the report lists the variables the tool's deps name — by name and use, never whether the process sets them", async () => {
    const call = await agboss(["check", "--application", PING], process.cwd(), {});

    expect(call.stdout).toMatch(/PROFILE_ENV_REQUIRED {2}value\n/);
    // read with a default in one place and without in another: required wins
    expect(call.stdout).toMatch(/PROFILE_ENV_UPSTREAM {2}value\n/);
    expect(call.stdout).not.toContain("not set");
  });
});

describe("a component that cannot be built on a placeholder is a problem, not an internal error", () => {
  it("[environment.placeholder-failed] names the unset variable and carries no error text — the gate's, not the language's", async () => {
    const language = await agboss(["check", "--application", FUSSY, "--json"], process.cwd(), {});
    const call = await gateCheck(FUSSY, {});

    expect(language.code, language.stderr).toBe(0);
    expect(call.code).toBe(7);
    expect(problemsOf(call)).toContain("[environment.placeholder-failed]");
    expect(problemsOf(call)).toContain("PROFILE_ENV_REQUIRED");
    expect(problemsOf(call)).not.toContain("Invalid URL");
  });

  it("with the variable set the same application passes the gate", async () => {
    const call = await gateCheck(FUSSY, { PROFILE_ENV_REQUIRED: "https://set.example" });

    expect(call.code, call.stdout).toBe(0);
  });
});

describe("agboss gate check reads the profile's configureEnv and checks what is set", () => {
  it("an unset required variable is missing; a profile that gives it makes it set", async () => {
    const without = await gateCheck(PING, {});
    const staged = await gateCheck(PING, {}, "--profile", "staging");

    expect(problemsOf(without)).toContain(
      "[environment.missing-variable] PROFILE_ENV_REQUIRED is not set",
    );
    expect(problemsOf(staged)).not.toContain("environment.missing-variable");
  });

  it("a set variable its reference cannot read is [environment.invalid-value], the value never printed", async () => {
    const call = await gateCheck(PING, {
      PROFILE_ENV_REQUIRED: "x",
      PROFILE_ENV_RETRIES: "seven-secret",
    });

    expect(problemsOf(call)).toContain(
      "[environment.invalid-value] PROFILE_ENV_RETRIES is not an integer",
    );
    expect(call.stdout + call.stderr).not.toContain("seven-secret");
  });
});

describe("rag index is a real run: strict variables, the profile's values", () => {
  it("an unset required variable fails with [environment.missing-variable], nothing is indexed", async () => {
    const call = await agboss(["rag", "index", "--application", RAG], process.cwd(), {});

    expect(call.code).not.toBe(0);
    expect(call.stderr + call.stdout).toContain(
      "[environment.missing-variable] ENV_RAG_DOCS is not set",
    );
    expect(call.stdout).not.toContain("env-rag:");
  });

  it("--profile staging gives it from configureEnv", async () => {
    const call = await agboss(
      ["rag", "index", "--application", RAG, "--profile", "staging"],
      process.cwd(),
      {},
    );

    expect(call.code, call.stderr).toBe(0);
    expect(call.stdout).toContain("env-rag: 12 documents");
  });

  it("the process's variable is used without a profile", async () => {
    const call = await agboss(["rag", "index", "--application", RAG], process.cwd(), {
      ENV_RAG_DOCS: "ab",
    });

    expect(call.code, call.stderr).toBe(0);
    expect(call.stdout).toContain("env-rag: 2 documents");
  });
});
