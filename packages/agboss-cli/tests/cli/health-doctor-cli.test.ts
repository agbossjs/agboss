/**
 * #1624 AC4: `agboss health` reports the readiness (or `--probe liveness`) of the application booted as an
 * operator's read — it registers no build in the store — and exits 4 when unhealthy; `agboss doctor` diagnoses the
 * variables the application reads, the CLI's state file, the database schema and the readiness in one report,
 * never printing a secret's value.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agboss, envelope, fixture } from "./agboss.js";

const HEALTH_APP = fixture("cli/health/health.application.ts");
const KEYLESS_APP = fixture("cli/keyless-pii.application.ts");
const KEYED_APP = fixture("cli/keyed-pii.application.ts");
const STORE_KEYED_APP = fixture("cli/store-keyed-pii.application.ts");
const NEEDS_APP = fixture("cli/env-needs.application.ts");
const SECRET = "sk-live-do-not-print-0123456789";

const folders: string[] = [];
const project = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "agboss-1624-health-"));
  folders.push(dir);
  return dir;
};

afterEach(() => {
  delete process.env.AGBOSS_FIXTURE_HEALTH;
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const call = async (
  cwd: string,
  argv: readonly string[],
  application = HEALTH_APP,
  env: NodeJS.ProcessEnv = {},
) => {
  const result = await agboss([...argv, "--application", application, "--json"], cwd, env);
  return {
    code: result.code,
    call: result,
    body: envelope(result) as Record<string, unknown> & {
      result?: Record<string, unknown>;
      error?: Record<string, unknown>;
    },
  };
};

describe("AC4: agboss health", () => {
  it("AC4: a healthy application is exit 0 with the report of every component", async () => {
    const { code, body, call: outcome } = await call(project(), ["health"]);

    expect(code, outcome.stderr).toBe(0);
    expect(body.result).toMatchObject({ status: "healthy", isAlive: true, isReady: true });
    const components = body.result?.components as { name: string; kind: string }[];
    expect(components.map((component) => component.name)).toContain("state-health-check");
  });

  it("AC4: --probe liveness runs no store or project check", async () => {
    process.env.AGBOSS_FIXTURE_HEALTH = "unhealthy";

    const live = await call(project(), ["health", "--probe", "liveness"]);
    const ready = await call(project(), ["health"]);

    expect(live.code).toBe(0);
    expect(
      (live.body.result?.components as { name: string }[]).map((one) => one.name),
    ).not.toContain("state-health-check");
    expect(ready.code).toBe(4);
  });

  it("AC4: an unhealthy application is health.unhealthy, exit 4, with the report and the failing component named", async () => {
    process.env.AGBOSS_FIXTURE_HEALTH = "unhealthy";

    const { code, body } = await call(project(), ["health"]);

    expect(code).toBe(4);
    expect(body).toMatchObject({ ok: false, error: { code: "health.unhealthy", exitCode: 4 } });
    expect(String(body.error?.message)).toContain("state-health-check");
    expect(String(body.error?.message)).toContain("the CRM is unreachable");
  });

  it("AC4: a degraded application is exit 0, and exit 4 with --fail-on-degraded", async () => {
    process.env.AGBOSS_FIXTURE_HEALTH = "degraded";

    const plain = await call(project(), ["health"]);
    const strict = await call(project(), ["health", "--fail-on-degraded"]);

    expect(plain.code).toBe(0);
    expect(plain.body.result).toMatchObject({ status: "degraded" });
    expect(strict.code).toBe(4);
    expect(strict.body.error).toMatchObject({ code: "health.unhealthy" });
  });

  it("AC4: registers no build in the store: agboss snapshots export lists none after health", async () => {
    const cwd = project();

    await call(cwd, ["health"]);
    const snapshots = await call(cwd, ["snapshots", "export"]);

    expect(snapshots.code, snapshots.call.stderr).toBe(0);
    expect(JSON.stringify(snapshots.body.result)).not.toContain("buildId");
  });

  it("AC4: an unknown probe is a usage error", async () => {
    const { code } = await call(project(), ["health", "--probe", "startup"]);

    expect(code).toBe(2);
  });
});

describe("AC4: agboss doctor", () => {
  it("AC4: a missing variable is named with its rule, never valued, and fails the report (exit 4, doctor.unhealthy)", async () => {
    const {
      code,
      body,
      call: outcome,
    } = await call(project(), ["doctor"], NEEDS_APP, { ENV_NEEDS_KEY: SECRET });

    expect(code).toBe(4);
    expect(body.error).toMatchObject({ code: "doctor.unhealthy" });
    const checks = (
      body.result as { checks: { check: string; level: string; message: string; code?: string }[] }
    ).checks;
    expect(checks).toContainEqual(
      expect.objectContaining({
        check: "environment",
        level: "fail",
        code: "environment.missing-variable",
      }),
    );
    expect(checks.map((one) => one.message).join(" ")).toContain("ENV_NEEDS_URL");
    expect(outcome.stdout + outcome.stderr).not.toContain(SECRET);
  });

  it("AC4: with every variable set the report is ok, exit 0, and no secret is printed", async () => {
    const {
      code,
      body,
      call: outcome,
    } = await call(project(), ["doctor"], NEEDS_APP, {
      ENV_NEEDS_URL: "https://example.test",
      ENV_NEEDS_KEY: SECRET,
    });

    expect(code, outcome.stderr).toBe(0);
    expect(body.result).toMatchObject({ ok: true });
    expect(outcome.stdout + outcome.stderr).not.toContain(SECRET);
    expect(outcome.stdout).not.toContain("https://example.test");
  });

  it("AC4: a state file others can read is run.state-unsafe: the pauses' ids are in it", async () => {
    const cwd = project();
    mkdirSync(join(cwd, ".agboss"), { mode: 0o700 });
    const file = join(cwd, ".agboss", "cli.sqlite");
    writeFileSync(file, "");
    chmodSync(file, 0o644);

    const { code, body, call: outcome } = await call(cwd, ["doctor"]);

    expect(code).toBe(4);
    expect(body.error).toMatchObject({ code: "doctor.unhealthy" });
    const checks = (body.result as { checks: { check: string; level: string; code?: string }[] })
      .checks;
    expect(checks).toContainEqual(
      expect.objectContaining({ check: "cli-state", level: "fail", code: "run.state-unsafe" }),
    );
    expect(outcome.stderr).toContain("readable by others");
    expect(existsSync(file)).toBe(true);
  });

  it("AC4: a private state file, a healthy application and no database schema to report are ok", async () => {
    const cwd = project();
    await call(
      cwd,
      ["run", "--start", "test-workflow-start", "--input", '{"text":"hi"}'],
      HEALTH_APP,
    ).catch(() => undefined);

    const { code, body } = await call(cwd, ["doctor"]);

    expect(code).toBe(0);
    const checks = (body.result as { checks: { check: string; level: string }[] }).checks;
    expect(checks.map((one) => one.check)).toEqual(
      expect.arrayContaining(["environment", "cli-state", "database", "readiness"]),
    );
    expect(checks.every((one) => one.level !== "fail")).toBe(true);
    // #1689: every built-in store answers holdsDataOf, so the fence rows of ended trees are collected
    expect(checks).toContainEqual(expect.objectContaining({ check: "retention", level: "ok" }));
  });

  it("#1774: PII policies and no secret: an informational line, the report ok; none with the secret set", async () => {
    const keyless = await call(project(), ["doctor"], KEYLESS_APP, { KEYLESS_POLICY_KEY: SECRET });
    const keyed = await call(project(), ["doctor"], KEYED_APP, { KEYED_PII_KEY: SECRET });

    interface Checks {
      readonly checks: { check: string; level: string; message: string }[];
    }
    const told = (body: { result?: unknown }) =>
      (body.result as Checks).checks.filter((one) => one.check === "pii-secret");
    expect(keyless.code, keyless.call.stderr).toBe(0);
    const [line, ...more] = told(keyless.body);
    expect(more).toEqual([]);
    expect(line?.level).toBe("info");
    expect(line?.message).toContain("mask-email-pii-policy");
    expect(line?.message).toContain("one execution");
    // a policy with a secret of its own has stable surrogates
    expect(line?.message).not.toContain("own-key-pii-policy");
    expect(keyed.code, keyed.call.stderr).toBe(0);
    expect(told(keyed.body)).toEqual([]);
  });

  it("#1774: a PII secret that a secret store holds is a secret: no line, the report ok", async () => {
    const held = await call(project(), ["doctor"], STORE_KEYED_APP);

    const { checks } = held.body.result as { readonly checks: { check: string }[] };
    expect(held.code, held.call.stderr).toBe(0);
    expect(checks.map((one) => one.check)).toContain("readiness");
    expect(checks.map((one) => one.check)).not.toContain("pii-secret");
  });

  it("#1843: a secret shorter than 8 characters warns with environment.short-secret-unscrubbed, never printing the value", async () => {
    const shortSecret = "abcd";
    const {
      code,
      body,
      call: outcome,
    } = await call(project(), ["doctor"], NEEDS_APP, {
      ENV_NEEDS_URL: "https://example.invalid",
      ENV_NEEDS_KEY: shortSecret,
    });

    expect(code, outcome.stderr).toBe(0);
    const checks = (
      body.result as { checks: { check: string; level: string; code?: string; message: string }[] }
    ).checks;
    const warning = checks.find((one) => one.code === "environment.short-secret-unscrubbed");
    expect(warning).toBeDefined();
    expect(warning?.level).toBe("warn");
    expect(warning?.message).toMatch(/NeedsObserver\..*key/);
    expect(warning?.message).toContain("ENV_NEEDS_KEY");
    expect(outcome.stdout + outcome.stderr).not.toContain(shortSecret);
  });

  it("AC4: a failing project check is a failing readiness finding", async () => {
    process.env.AGBOSS_FIXTURE_HEALTH = "unhealthy";

    const { code, call: outcome } = await call(project(), ["doctor"]);

    expect(code).toBe(4);
    expect(outcome.stdout + outcome.stderr).toContain("state-health-check");
  });
});
