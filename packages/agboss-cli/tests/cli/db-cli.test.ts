/**
 * #1624 AC5: `agboss db <status|check|migrate>` — the schema read, judged and migrated by #1617's rules: an
 * `online-safe` step is applied with the previous build running, a `stop-required` one is refused under `--online-only`
 * (exit 6, `db.stop-required`) and by live leases or instances (exit 4) unless `--allow-live-leases`; and `agboss
 * migrate db` still works, with a deprecation warning in the envelope.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  MigrationSafety,
  type SchemaRolloutState,
  type StorageSchemaReport,
} from "@agboss/core/stores";
import { dbFixture } from "../fixtures/cli/db/db.application.js";
import { agboss, envelope, fixture } from "./agboss.js";

const APPLICATION = fixture("cli/db/db.application.ts");
const ENV = { AGBOSS_FIXTURE_DB_IDEMPOTENCY: "db-fixture-idempotency-secret-0123456789" };

const step = (name: string, safety: MigrationSafety) => ({
  version: 2,
  name,
  safety,
  minReaderVersion: safety === MigrationSafety.StopRequired ? 2 : 1,
});
const SAFE = step("0002_add_column", MigrationSafety.OnlineSafe);
const STOP = step("0003_drop_old", MigrationSafety.StopRequired);

/** The driver's report: a database at version 1 of 3, with what a test names. */
const report = (
  over: Partial<StorageSchemaReport> & { rollout: SchemaRolloutState },
): StorageSchemaReport => ({
  backend: "fixture-sql",
  target: "fixture-sql (schema public)",
  appliedVersion: 1,
  expectedVersion: 3,
  applied: [],
  pending: [],
  liveLeases: 0,
  liveInstances: 0,
  ...over,
});

beforeEach(() => {
  dbFixture.applied.length = 0;
});
afterEach(() => {
  dbFixture.report = undefined;
  dbFixture.failWith = undefined;
});

const run = async (argv: readonly string[]) => {
  const call = await agboss([...argv, "--application", APPLICATION, "--json"], process.cwd(), ENV);
  return {
    code: call.code,
    call,
    body: envelope(call) as Record<string, unknown> & {
      result?: Record<string, unknown>;
      error?: Record<string, unknown>;
      warnings?: string[];
    },
  };
};

describe("AC5: agboss db status", () => {
  it("AC5: reports the versions, the steps with their safety, the live leases and instances and the rollout; exit 0", async () => {
    dbFixture.report = report({
      rollout: "stop-required",
      pending: [SAFE, STOP],
      liveLeases: 2,
      liveInstances: 1,
    });

    const { code, body } = await run(["db", "status"]);

    expect(code).toBe(0);
    expect(body.result).toMatchObject({
      backend: "fixture-sql",
      target: "fixture-sql (schema public)",
      appliedVersion: 1,
      expectedVersion: 3,
      rollout: "stop-required",
      liveLeases: 2,
      liveInstances: 1,
      pending: [
        { name: "0002_add_column", safety: "online-safe" },
        { name: "0003_drop_old", safety: "stop-required" },
      ],
    });
  });

  it("AC5: a database that is too new is still a report, exit 0: status reports, check judges", async () => {
    dbFixture.report = report({ rollout: "too-new", appliedVersion: 9 });

    const { code, body } = await run(["db", "status"]);

    expect(code).toBe(0);
    expect(body.result).toMatchObject({ rollout: "too-new", appliedVersion: 9 });
  });

  it("AC5: an application whose driver reports no schema says so: exit 0", async () => {
    const call = await agboss(
      [
        "db",
        "status",
        "--application",
        fixture("cli/headless-pause/headless-pause.workflow.ts"),
        "--json",
      ],
      process.cwd(),
    );

    expect(call.code, call.stderr).toBe(0);
    expect(envelope(call).result).toMatchObject({ backend: null, rollout: "unknown" });
  });

  it("AC5: prints no password: the report carries the driver's non-secret label only", async () => {
    dbFixture.report = report({ rollout: "current", pending: [] });

    const { call } = await run(["db", "status"]);

    expect(call.stdout + call.stderr).not.toMatch(/password|secret|:\/\/[^ ]*@/i);
  });
});

describe("AC5: agboss db check", () => {
  it("AC5: a current database is ready: exit 0", async () => {
    dbFixture.report = report({ rollout: "current", appliedVersion: 3, pending: [] });

    const { code, body } = await run(["db", "check"]);

    expect(code).toBe(0);
    expect(body.result).toMatchObject({ ready: true, rollout: "current" });
  });

  it("AC5: a pending step is db.migration-pending, exit 6, with the command to run", async () => {
    dbFixture.report = report({ rollout: "online-safe", pending: [SAFE] });

    const { code, body } = await run(["db", "check"]);

    expect(code).toBe(6);
    expect(body.error).toMatchObject({
      code: "db.migration-pending",
      exitCode: 6,
      nextCommand: "agboss db migrate --json",
    });
  });

  it("AC5: --online-only is ready when every pending step is online-safe, and for a new database", async () => {
    dbFixture.report = report({ rollout: "online-safe", pending: [SAFE] });
    const safe = await run(["db", "check", "--online-only"]);
    dbFixture.report = report({
      rollout: "uninitialized",
      appliedVersion: 0,
      pending: [SAFE, STOP],
    });
    const fresh = await run(["db", "check", "--online-only"]);

    expect([safe.code, fresh.code]).toEqual([0, 0]);
    expect(safe.body.result).toMatchObject({ ready: true });
  });

  it("AC5: --online-only with a stop-required step pending is db.stop-required, exit 6", async () => {
    dbFixture.report = report({ rollout: "stop-required", pending: [SAFE, STOP] });

    const { code, body } = await run(["db", "check", "--online-only"]);

    expect(code).toBe(6);
    expect(body.error).toMatchObject({ code: "db.stop-required", exitCode: 6 });
    expect(String(body.error?.message)).toContain("0003_drop_old");
  });

  it.each([
    ["too-new", "db.schema-too-new"],
    ["incompatible", "db.schema-incompatible"],
    ["incomplete", "db.migration-incomplete"],
  ] as const)(
    "AC5: a %s schema is %s, exit 6, with or without --online-only",
    async (rollout, code) => {
      dbFixture.report = report({ rollout });

      const plain = await run(["db", "check"]);
      const online = await run(["db", "check", "--online-only"]);

      expect([plain.code, online.code]).toEqual([6, 6]);
      expect(plain.body.error).toMatchObject({ code });
      expect(online.body.error).toMatchObject({ code });
    },
  );
});

describe("AC5: agboss db migrate", () => {
  it("AC5: applies the online-safe steps, and says so", async () => {
    dbFixture.report = report({
      rollout: "online-safe",
      pending: [SAFE],
      liveLeases: 4,
      liveInstances: 2,
    });

    const { code, body, call } = await run(["db", "migrate", "--online-only"]);

    expect(code, call.stderr).toBe(0);
    expect(body.result).toMatchObject({
      backend: "fixture-sql",
      applied: ["0002_add_column"],
      dryRun: false,
    });
    expect(dbFixture.applied).toEqual(["0002_add_column"]);
  });

  it("AC5: --online-only refuses a stop-required step before any is applied: db.stop-required, exit 6", async () => {
    dbFixture.report = report({ rollout: "stop-required", pending: [SAFE, STOP] });

    const { code, body } = await run(["db", "migrate", "--online-only"]);

    expect(code).toBe(6);
    expect(body.error).toMatchObject({ code: "db.stop-required" });
    expect(dbFixture.applied).toEqual([]);
  });

  it("AC5: a stop-required step with live leases is store.live-leases, exit 4; with live instances store.live-instances; --allow-live-leases passes", async () => {
    dbFixture.report = report({ rollout: "stop-required", pending: [STOP], liveLeases: 3 });
    const leases = await run(["db", "migrate"]);
    dbFixture.report = report({ rollout: "stop-required", pending: [STOP], liveInstances: 2 });
    const instances = await run(["db", "migrate"]);
    const allowed = await run(["db", "migrate", "--allow-live-leases"]);

    expect([leases.code, instances.code]).toEqual([4, 4]);
    expect(leases.body.error).toMatchObject({ code: "store.live-leases" });
    expect(instances.body.error).toMatchObject({ code: "store.live-instances" });
    expect(allowed.code).toBe(0);
    expect(dbFixture.applied).toEqual(["0003_drop_old"]);
  });

  it("AC5: a database nobody has initialised is migrated under --online-only whatever is live", async () => {
    dbFixture.report = report({
      rollout: "uninitialized",
      appliedVersion: 0,
      pending: [SAFE, STOP],
      liveLeases: 9,
    });

    const { code } = await run(["db", "migrate", "--online-only"]);

    expect(code).toBe(0);
    expect(dbFixture.applied).toEqual(["0002_add_column", "0003_drop_old"]);
  });

  it("AC5: --dry-run lists the steps and applies none; a refusal is the same as the real run's", async () => {
    dbFixture.report = report({ rollout: "online-safe", pending: [SAFE] });
    const dry = await run(["db", "migrate", "--dry-run"]);
    dbFixture.report = report({ rollout: "stop-required", pending: [STOP] });
    const refused = await run(["db", "migrate", "--dry-run", "--online-only"]);

    expect(dry.body.result).toMatchObject({ applied: ["0002_add_column"], dryRun: true });
    expect(refused.code).toBe(6);
    expect(dbFixture.applied).toEqual([]);
  });

  it("AC5: a schema too new is db.schema-too-new, exit 6, nothing applied", async () => {
    dbFixture.report = report({ rollout: "too-new", appliedVersion: 9, pending: [] });

    const { code, body } = await run(["db", "migrate"]);

    expect(code).toBe(6);
    expect(body.error).toMatchObject({ code: "db.schema-too-new" });
    expect(dbFixture.applied).toEqual([]);
  });
});

describe("AC5: agboss migrate db is db migrate, deprecated", () => {
  it("AC5: still migrates, and the envelope warns", async () => {
    dbFixture.report = report({ rollout: "online-safe", pending: [SAFE] });

    const { code, body, call } = await run(["migrate", "db"]);

    expect(code, call.stderr).toBe(0);
    expect(body.result).toMatchObject({ applied: ["0002_add_column"] });
    expect(body.warnings?.join(" ")).toContain("agboss db migrate");
    expect(dbFixture.applied).toEqual(["0002_add_column"]);
  });

  it("AC5: keeps its --allow-live-leases and its refusal of live leases", async () => {
    dbFixture.report = report({ rollout: "stop-required", pending: [STOP], liveLeases: 1 });

    const refused = await run(["migrate", "db"]);
    const allowed = await run(["migrate", "db", "--allow-live-leases"]);

    expect(refused.code).toBe(4);
    expect(refused.body.error).toMatchObject({ code: "store.live-leases" });
    expect(allowed.code).toBe(0);
  });

  it("AC5: migrate imports is untouched by the database's verbs", async () => {
    const call = await agboss(["migrate", "nothing", "--json"], process.cwd());

    expect(call.code).toBe(2);
  });
});

describe("AC5: a driver's error never reaches the terminal with its secret", () => {
  const URL_WITH_PASSWORD = "postgres://u:s3cret@h/db";

  it("AC5: store.unreachable names the error's code, never its message", async () => {
    dbFixture.failWith = Object.assign(new Error(`connect failed: ${URL_WITH_PASSWORD}`), {
      code: "ECONNREFUSED",
    });

    const status = await run(["db", "status"]);
    const migrate = await run(["db", "migrate"]);

    for (const outcome of [status, migrate]) {
      expect(outcome.code).toBe(4);
      expect(outcome.body.error).toMatchObject({ code: "store.unreachable" });
      expect(String(outcome.body.error?.message)).toContain("ECONNREFUSED");
      expect(outcome.call.stdout + outcome.call.stderr).not.toContain("s3cret");
    }
  });

  it("AC5: the same for a plain error without a code, and in doctor", async () => {
    dbFixture.failWith = new Error(`getaddrinfo ${URL_WITH_PASSWORD}`);

    const check = await run(["db", "check"]);
    const doctor = await run(["doctor"]);

    expect(check.body.error).toMatchObject({ code: "store.unreachable" });
    expect(
      check.call.stdout + check.call.stderr + doctor.call.stdout + doctor.call.stderr,
    ).not.toContain("s3cret");
  });
});
