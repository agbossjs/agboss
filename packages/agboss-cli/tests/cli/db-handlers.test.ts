/**
 * #1624 AC5: `agboss db` and the deprecated `agboss migrate db`, on a core that answers what the test says: exactly
 * the lines said, the results returned, the options handed to the migration, and each refusal as its CLI code.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AGBossError } from "@agboss/core";
import { StoreError, StoreErrorKind } from "@agboss/core/stores";
import type { CommandContext, OptionValues } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

const state: {
  report: unknown;
  run: unknown;
  failure: Error | undefined;
  /** The refusal of a driver that migrates a schema it cannot inspect. */
  uninspectable: Error | undefined;
  migrateOptions: unknown[];
  profiles: unknown[];
  envs: unknown[];
  reads: unknown[];
  /** What the application's listing gives; an error: it cannot be opened. */
  pauses: readonly unknown[] | Error;
  closed: number;
} = {
  report: undefined,
  run: undefined,
  failure: undefined,
  uninspectable: undefined,
  migrateOptions: [],
  profiles: [],
  envs: [],
  reads: [],
  pauses: [],
  closed: 0,
};

vi.mock("@agboss/core/internal", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@agboss/core/internal")>()),
  // the environment of the application, made of the process's (#1619)
  withApplicationEnv: (
    _assembled: unknown,
    options: { readonly processEnv: NodeJS.ProcessEnv; readonly reads?: string },
    work: (env: NodeJS.ProcessEnv) => Promise<unknown>,
  ) => {
    state.reads.push(options.reads);
    return work({ ...options.processEnv, FROM: "application" });
  },
  inspectedDatabaseOf: (_storage: unknown, env: unknown) => {
    state.envs.push(env);
    return state.failure === undefined
      ? Promise.resolve(state.report)
      : Promise.reject(state.failure);
  },
  uninspectableDatabaseOf: () => state.uninspectable,
  migratedDatabaseOf: (_storage: unknown, env: unknown, options: unknown) => {
    state.envs.push(env);
    state.migrateOptions.push(options);
    return state.failure === undefined ? Promise.resolve(state.run) : Promise.reject(state.failure);
  },
}));
vi.mock("../../src/cli/cli-application.js", () => ({
  loadCliApplication: () => Promise.resolve({}),
  assembleApplication: (_context: unknown, _loaded: unknown, profile: unknown) => {
    state.profiles.push(profile);
    return Promise.resolve({ storage: "storage" });
  },
}));
vi.mock("../../src/operator/local-surface.js", () => ({
  openLocalOperatorSurface: () =>
    state.pauses instanceof Error
      ? Promise.reject(state.pauses)
      : Promise.resolve({
          listPauses: () => Promise.resolve({ items: state.pauses }),
          close: () => {
            state.closed += 1;
            return Promise.resolve();
          },
        }),
}));

const { handle, dbErrorOf, migrateDatabase } = await import("../../src/db.js");
const { MigrationRefusal, MigrationRefusedError } = await import("@agboss/core/internal");

const said: string[] = [];
const warned: string[] = [];
const contextOf = (positionals: readonly string[], values: OptionValues = {}): CommandContext =>
  asFixture<CommandContext>({
    command: "db",
    values,
    positionals,
    json: true,
    io: { env: {} },
    say: (line: string) => said.push(line),
    warn: (line: string) => warned.push(line),
  });

const report = (over: Record<string, unknown> = {}) => ({
  backend: "fixture-sql",
  target: "fixture-sql (schema public)",
  appliedVersion: 1,
  expectedVersion: 3,
  applied: [],
  pending: [],
  liveLeases: 0,
  liveInstances: 0,
  rollout: "current",
  ...over,
});
const STEP = { version: 2, name: "0002_add", safety: "online-safe", minReaderVersion: 1 };

beforeEach(() => {
  state.report = undefined;
  state.run = undefined;
  state.failure = undefined;
  state.uninspectable = undefined;
  state.migrateOptions = [];
  state.profiles = [];
  state.envs = [];
  state.reads = [];
  state.pauses = [];
  state.closed = 0;
  said.length = 0;
  warned.length = 0;
});

describe("#1619: the environment of agboss db", () => {
  it("every verb opens the database by the application's environment, never the shell's alone", async () => {
    state.report = report();
    state.run = { backend: "fixture-sql", applied: [], dryRun: false };
    await handle(contextOf(["status"]));
    await handle(contextOf(["check"]));
    await handle(contextOf(["migrate"]));
    await migrateDatabase(contextOf(["db"]));
    expect(state.envs).toEqual(Array.from({ length: 4 }, () => ({ FROM: "application" })));
    // and asks for the database's secrets, no other: a migration's role may read nothing else
    expect(state.reads).toEqual(Array.from({ length: 4 }, () => "database"));
  });
});

describe("agboss db status", () => {
  it("says the target, the versions, each pending step and what is live; returns the report as it is", async () => {
    state.report = report({
      rollout: "stop-required",
      pending: [STEP],
      liveLeases: 2,
      liveInstances: 1,
    });

    const outcome = await handle(contextOf(["status"], { profile: "prod" }));

    expect(said).toEqual([
      "fixture-sql: fixture-sql (schema public)",
      "schema 1 of 3: stop-required",
      "  pending 0002_add (online-safe, readers from schema 1)",
      "live: 2 leases, 1 instances",
    ]);
    expect(outcome.result).toStrictEqual(state.report);
    expect(outcome.result).not.toBe(state.report);
    expect(state.profiles).toEqual(["prod"]);
  });

  it("says nothing of what is live when nothing is, whether leases or instances are the one that is", async () => {
    state.report = report({ liveLeases: 0, liveInstances: 0 });
    await handle(contextOf(["status"]));
    expect(said).toHaveLength(2);

    said.length = 0;
    state.report = report({ liveLeases: 1 });
    await handle(contextOf(["status"]));
    expect(said[2]).toBe("live: 1 leases, 0 instances");

    said.length = 0;
    state.report = report({ liveInstances: 1 });
    await handle(contextOf(["status"]));
    expect(said[2]).toBe("live: 0 leases, 1 instances");
  });

  it("a driver that reports no schema is said so, rollout unknown", async () => {
    const outcome = await handle(contextOf(["status"]));

    expect(said).toEqual([
      "the application's database driver reports no schema (it keeps none, or cannot read it)",
    ]);
    expect(outcome.result).toStrictEqual({ backend: null, rollout: "unknown" });
  });
});

describe("agboss db check", () => {
  it("a current database is ready, with the lines of status", async () => {
    state.report = report({ appliedVersion: 3 });

    const outcome = await handle(contextOf(["check"]));

    expect(said).toEqual(["fixture-sql: fixture-sql (schema public)", "schema 3 of 3: current"]);
    expect(outcome.result).toStrictEqual({
      ...(state.report as object),
      ready: true,
      assignedPauses: { items: [], more: false },
    });
    expect(state.closed).toBe(1);
  });

  it("#1520: lists the open pauses that name persons, and is ready with them; one that cannot be read is said, never a failure", async () => {
    state.report = report({ appliedVersion: 3 });
    const pause = { pauseKey: "k-1", tenantId: "acme", target: "refund", assignees: ["-100"] };
    state.pauses = [{ ...pause, respondent: "delegate" }];

    const listed = await handle(contextOf(["check"]));

    expect(listed.result).toMatchObject({
      ready: true,
      assignedPauses: { items: [pause], more: false },
    });
    expect(said.at(-1)).toBe("  k-1  refund  -100");

    state.pauses = new Error("no such variable");
    const unread = await handle(contextOf(["check"]));

    expect(unread.result).toStrictEqual({ ...(state.report as object), ready: true });
    expect(said.at(-1)).toMatch(/^the open pauses that name assignees could not be listed/);
  });

  it("a driver that reports no schema has nothing to check: ready", async () => {
    const outcome = await handle(contextOf(["check"]));

    expect(said).toEqual(["the application's database driver reports no schema: nothing to check"]);
    expect(outcome.result).toStrictEqual({ backend: null, rollout: "unknown", ready: true });
  });

  it("--online-only with nothing to migrate is ready too", async () => {
    const outcome = await handle(contextOf(["check"], { "online-only": true }));

    expect(outcome.result).toStrictEqual({ backend: null, rollout: "unknown", ready: true });
  });

  it("a driver that migrates a schema it cannot inspect is never said to be ready, and fails --online-only", async () => {
    state.uninspectable = new MigrationRefusedError({
      reason: MigrationRefusal.Uninspectable,
      message: "cannot inspect",
    });

    const outcome = await handle(contextOf(["check"]));

    expect(said).toEqual([
      "the application's database driver cannot inspect its schema: whether a migration is pending is not known",
    ]);
    expect(outcome.result).toStrictEqual({ backend: null, rollout: "unknown", ready: null });
    await expect(handle(contextOf(["check"], { "online-only": true }))).rejects.toMatchObject({
      kind: "compatibility",
      code: "db.uninspectable",
      message: "cannot inspect",
    });
  });

  it("a pending step is db.migration-pending naming the versions and the steps, and the command that migrates", async () => {
    state.report = report({ rollout: "online-safe", pending: [STEP, STEP] });

    await expect(handle(contextOf(["check"]))).rejects.toMatchObject({
      kind: "compatibility",
      code: "db.migration-pending",
      message: "the fixture-sql database is at schema 1; this build expects 3 (2 pending step(s))",
      advice: { nextCommand: "agboss db migrate --json" },
    });
  });

  it("--online-only passes online-safe steps, refuses a stop-required one with the live counts not a reason", async () => {
    state.report = report({ rollout: "online-safe", pending: [STEP], liveLeases: 9 });
    const ready = await handle(contextOf(["check"], { "online-only": true }));
    expect((ready.result as { ready: boolean }).ready).toBe(true);

    state.report = report({
      rollout: "stop-required",
      pending: [{ ...STEP, name: "0003_drop", safety: "stop-required" }],
    });
    await expect(handle(contextOf(["check"], { "online-only": true }))).rejects.toMatchObject({
      code: "db.stop-required",
      kind: "compatibility",
    });
  });

  it("a stop-required step with live leases is no refusal of check: it reports, migrate judges (leases allowed)", async () => {
    state.report = report({
      rollout: "stop-required",
      pending: [STEP],
      liveLeases: 4,
      liveInstances: 3,
    });

    await expect(handle(contextOf(["check"]))).rejects.toMatchObject({
      code: "db.migration-pending",
    });
  });
});

describe("agboss db migrate", () => {
  it("hands over exactly the three flags, and says the steps and how many", async () => {
    state.run = { backend: "fixture-sql", applied: ["0002_add", "0003_x"], dryRun: false };

    const outcome = await handle(
      contextOf(["migrate"], { "online-only": true, "allow-live-leases": true, "dry-run": false }),
    );

    expect(state.migrateOptions).toEqual([
      { allowLiveLeases: true, onlineOnly: true, dryRun: false },
    ]);
    expect(said).toEqual([
      "  0002_add",
      "  0003_x",
      "Database migrated (fixture-sql): 2 steps applied",
    ]);
    expect(outcome.result).toBe(state.run);
  });

  it("a dry run says it would, and the flags default to false", async () => {
    state.run = { backend: "fixture-sql", applied: ["0002_add"], dryRun: true };

    await handle(contextOf(["migrate"], { "dry-run": true }));

    expect(state.migrateOptions).toEqual([
      { allowLiveLeases: false, onlineOnly: false, dryRun: true },
    ]);
    expect(said).toEqual([
      "  0002_add",
      "Database would be migrated (fixture-sql): 1 steps pending",
    ]);
  });

  it("a driver that migrates nothing is said so", async () => {
    const outcome = await handle(contextOf(["migrate"]));

    expect(said).toEqual([
      "Nothing to migrate: the application's database driver migrates nothing.",
    ]);
    expect(outcome.result).toStrictEqual({ backend: null, applied: [], dryRun: false });
  });

  it("the deprecated name warns on stderr and in the envelope, and migrates the same", async () => {
    state.run = { backend: "fixture-sql", applied: [], dryRun: false };
    const warning =
      "agboss migrate db is deprecated: use agboss db migrate (and agboss db status | check)";

    const outcome = await migrateDatabase(contextOf(["db"]));

    expect(warned).toEqual([warning]);
    expect(outcome.warnings).toEqual([warning]);
    expect(outcome.result).toBe(state.run);
    state.failure = new CliError("conflict", "x.y", "no");
    await expect(migrateDatabase(contextOf(["db"]))).rejects.toMatchObject({ code: "x.y" });
  });
});

describe("agboss db: the verb, and the refusals of the core as CLI codes", () => {
  it("an unknown verb, none, or an extra argument is usage.missing-argument", async () => {
    for (const positionals of [["nope"], [], ["status", "extra"]])
      await expect(handle(contextOf(positionals))).rejects.toMatchObject({
        kind: "usage",
        code: "usage.missing-argument",
        message: 'expected "agboss db <status|check|migrate>" — see agboss help db',
      });
  });

  it.each([
    [MigrationRefusal.StopRequired, "compatibility", "db.stop-required"],
    [MigrationRefusal.SchemaIncompatible, "compatibility", "db.schema-incompatible"],
    [MigrationRefusal.MigrationIncomplete, "compatibility", "db.migration-incomplete"],
    [MigrationRefusal.Uninspectable, "compatibility", "db.uninspectable"],
    [MigrationRefusal.LiveInstances, "conflict", "store.live-instances"],
  ] as const)("a %s refusal is %s %s with its words", (reason, kind, code) => {
    const mapped = dbErrorOf(new MigrationRefusedError({ reason, message: "the words" }));

    expect(mapped).toBeInstanceOf(CliError);
    expect(mapped).toMatchObject({ kind, code, message: "the words" });
  });

  it("a schema too new is db.schema-too-new, live leases store.live-leases with the way out", () => {
    const tooNew = StoreError.of(StoreErrorKind.SchemaTooNew, { message: "newer" });
    const leases = StoreError.of(StoreErrorKind.LiveLeases, { message: "live" });

    expect(dbErrorOf(tooNew)).toMatchObject({
      kind: "compatibility",
      code: "db.schema-too-new",
      message: "newer",
    });
    expect(dbErrorOf(leases)).toMatchObject({
      kind: "conflict",
      code: "store.live-leases",
      message: "live",
      advice: {
        hint: "wait about 30 s and try again; if they stay live, stop the instances; pass --allow-live-leases only when none runs",
      },
    });
  });

  it("another store error, or an error of the application or the CLI, passes; any other is store.unreachable by its code only", () => {
    const other = StoreError.of(StoreErrorKind.Mismatch, { message: "m" });
    const base = new AGBossError("x");
    const cli = new CliError("usage", "a.b", "c");

    expect(dbErrorOf(other)).toBe(other);
    expect(dbErrorOf(base)).toBe(base);
    expect(dbErrorOf(cli)).toBe(cli);
    expect(
      dbErrorOf(Object.assign(new Error("postgres://u:s3cret@h/db"), { code: "ECONNREFUSED" })),
    ).toMatchObject({
      kind: "conflict",
      code: "store.unreachable",
      message:
        "the database cannot be reached (ECONNREFUSED): check its settings and that it is up",
    });
  });
});
