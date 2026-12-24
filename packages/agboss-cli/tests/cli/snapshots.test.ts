/**
 * #1465 AC7, AC9 — `agboss snapshots export | activate`: the resume snapshots a store holds, with their builds by
 * rank, read before a deployment (`agboss check --against`), and the rollback that gives a build the top rank.
 * Neither registers the checkout it runs from; an activation needs `--dry-run` or `--yes`.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ExecutionRecordRepository } from "@agboss/core";
import { builtApplicationOf, createAppWith } from "@agboss/core/internal";
import { SqliteCheckoutApplication } from "../../../agboss/tests/infrastructure/sqlite/fixtures/checkout.application.js";
import { agboss, envelope } from "./agboss.js";

const APPLICATION = new URL(
  "../../../agboss/tests/infrastructure/sqlite/fixtures/checkout.application.ts",
  import.meta.url,
).pathname;
const CWD = mkdtempSync(join(tmpdir(), "agboss-snapshots-"));
const ENV = {
  AGBOSS_SQLITE_TEST_PATH: join(CWD, "app.db"),
  AGBOSS_SQLITE_TEST_IDEMPOTENCY: "snapshots-test-idempotency-secret-0123456789",
};
const BASE = ["--application", APPLICATION] as const;

interface Exported {
  readonly application: string;
  readonly snapshots: readonly {
    readonly snapshotHash: string;
    readonly builds: readonly { buildId: string; buildSequence: number; isLive: boolean }[];
    readonly resting: readonly unknown[];
  }[];
}

/** The ranks of the builds the file holds, read as an operator's own tool would. */
async function ranks(): Promise<readonly number[]> {
  const { app } = await builtApplicationOf(
    SqliteCheckoutApplication,
    { processEnv: ENV },
    { registersBuild: false },
  );
  try {
    const records = app.resolve(ExecutionRecordRepository);
    return (await records.builds.listBuilds("sqlite-checkout-application")).map(
      (one) => one.buildSequence,
    );
  } finally {
    await app.close();
  }
}

describe("#1465 AC7: agboss snapshots export", () => {
  it("an empty store exports no snapshot, and the export registers nothing", async () => {
    const call = await agboss(["snapshots", "export", ...BASE, "--json"], CWD, ENV);

    expect(call.code).toBe(0);
    expect(envelope(call)).toMatchObject({ ok: true, command: "snapshots" });
    expect((envelope(call).result as Exported).snapshots).toEqual([]);
    expect(await ranks()).toEqual([]);
  });

  it("a store with a build exports its snapshot and the build by rank, and registers nothing", async () => {
    const app = await createAppWith(SqliteCheckoutApplication, {
      registersBuild: true,
      processEnv: ENV,
    });
    await app.close();

    const call = await agboss(["snapshots", "export", ...BASE, "--json"], CWD, ENV);

    const result = envelope(call).result as Exported;
    expect(result.application).toBe("sqlite-checkout-application");
    expect(result.snapshots).toHaveLength(1);
    expect(result.snapshots[0]?.builds).toEqual([
      { buildId: expect.any(String), buildSequence: 1, isLive: false },
    ]);
    expect(await ranks()).toEqual([1]);
  });

  it("without --json it lists each snapshot with its builds", async () => {
    const call = await agboss(["snapshots", "export", ...BASE], CWD, ENV);

    expect(call.code).toBe(0);
    expect(call.stdout).toContain("snapshots of sqlite-checkout-application: 1");
    expect(call.stdout).toMatch(/build [0-9a-f]+\s+rank 1/);
  });
});

describe("#1465 AC9: agboss snapshots activate", () => {
  it("needs --build, and a confirmed change: exit 2 without --dry-run or --yes, whatever the terminal", async () => {
    const noBuild = await agboss(["snapshots", "activate", ...BASE, "--yes"], CWD, ENV);
    const unconfirmed = await agboss(
      ["snapshots", "activate", "--build", "x", ...BASE, "--json"],
      CWD,
      ENV,
    );

    expect(noBuild.code).toBe(2);
    expect(`${noBuild.stdout}${noBuild.stderr}`).toContain("--build");
    expect(unconfirmed.code).toBe(2);
    expect(envelope(unconfirmed)).toMatchObject({
      ok: false,
      error: {
        code: "usage.confirmation-required",
        nextCommand: `agboss snapshots activate --build x ${BASE.join(" ")} --dry-run`,
      },
    });
  });

  it("a build the application never registered is snapshots.unknown-build (exit 3), dry run or not", async () => {
    const dry = await agboss(
      ["snapshots", "activate", "--build", "nobody", "--dry-run", ...BASE, "--json"],
      CWD,
      ENV,
    );
    const real = await agboss(
      ["snapshots", "activate", "--build", "nobody", "--yes", ...BASE, "--json"],
      CWD,
      ENV,
    );

    for (const call of [dry, real]) {
      expect(call.code).toBe(3);
      expect(envelope(call)).toMatchObject({
        ok: false,
        error: { code: "snapshots.unknown-build" },
      });
    }
  });

  it("--dry-run says the rank the build would take and changes nothing; --yes gives it", async () => {
    const exported = envelope(await agboss(["snapshots", "export", ...BASE, "--json"], CWD, ENV))
      .result as Exported;
    const buildId = exported.snapshots[0]?.builds[0]?.buildId ?? "";

    const dry = await agboss(
      ["snapshots", "activate", "--build", buildId, "--dry-run", ...BASE, "--json"],
      CWD,
      ENV,
    );
    expect(envelope(dry).result).toMatchObject({
      dryRun: true,
      isRegistered: true,
      previousSequence: 1,
      buildSequence: 2,
    });
    expect(await ranks()).toEqual([1]);

    const done = await agboss(
      ["snapshots", "activate", "--build", buildId, "--yes", ...BASE, "--json"],
      CWD,
      ENV,
    );
    expect(envelope(done).result).toMatchObject({
      dryRun: false,
      previousSequence: 1,
      buildSequence: 2,
    });
    expect(done.stdout).toContain(buildId);
    expect(await ranks()).toEqual([2]);
  });

  it("a bare `agboss snapshots` or an unknown verb is a usage error", async () => {
    expect((await agboss(["snapshots", ...BASE], CWD, ENV)).code).toBe(2);
    expect((await agboss(["snapshots", "nope", ...BASE], CWD, ENV)).code).toBe(2);
  });
});
