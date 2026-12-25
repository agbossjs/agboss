/**
 * #1458 AC5 — `agboss holds list | lift | cancel`: the executions the framework holds, listed a page at a time,
 * lifted or cancelled together. A change needs `--dry-run` or, where stdin is not a terminal, `--yes`; a dry run
 * changes nothing; a selection by reason and build; nothing is asked of a pipe.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ExecutionLeaseRepository, ExecutionRecordRepository, HoldReason } from "@agboss/core";
import { usd } from "@agboss/core/units";
import { createAppWith } from "@agboss/core/internal";
import { SqliteCheckoutApplication } from "../../../agboss/tests/infrastructure/sqlite/fixtures/checkout.application.js";
import { agboss, envelope } from "./agboss.js";

const APPLICATION = new URL(
  "../../../agboss/tests/infrastructure/sqlite/fixtures/checkout.application.ts",
  import.meta.url,
).pathname;
const CWD = mkdtempSync(join(tmpdir(), "agboss-holds-"));
const ENV = {
  AGBOSS_SQLITE_TEST_PATH: join(CWD, "app.db"),
  AGBOSS_SQLITE_TEST_IDEMPOTENCY: "holds-test-idempotency-secret-0123456789",
};
const BASE = ["--application", APPLICATION] as const;

interface Listed {
  readonly items: readonly {
    readonly executionId: string;
    readonly reason: string;
    readonly heldAt?: string;
  }[];
  readonly nextCursor: string | null;
}

/** Holds two trees on the file, as an instance that met a checkpoint no key opens would have. */
async function seeded(): Promise<void> {
  const app = await createAppWith(SqliteCheckoutApplication, {
    registersBuild: true,
    processEnv: ENV,
  });
  try {
    const leases = app.resolve(ExecutionLeaseRepository);
    await leases.raiseFrameworkHold(
      { tenantId: "default", rootExecutionId: "run-a" },
      { reason: HoldReason.CheckpointUnreadable, heldByBuildId: "bad-build" },
    );
    await leases.raiseFrameworkHold(
      { tenantId: "default", rootExecutionId: "run-b" },
      { reason: HoldReason.RequiredInputMissing, heldByBuildId: "other-build" },
    );
  } finally {
    await app.close();
  }
}

describe("#1458 AC5: agboss holds", () => {
  it("list: nothing held is an empty page; a held execution shows its reason and build; --reason and --limit select, --cursor continues", async () => {
    const empty = envelope(await agboss(["holds", "list", ...BASE, "--json"], CWD, ENV));
    expect(empty).toMatchObject({ ok: true, command: "holds" });
    expect((empty.result as Listed).items).toEqual([]);

    await seeded();

    const all = envelope(
      await agboss(["holds", "list", ...BASE, "--limit", "1", "--json"], CWD, ENV),
    );
    const first = all.result as Listed;
    expect(first.items.map((one) => one.executionId)).toEqual(["run-a"]);
    expect(first.nextCursor).not.toBeNull();
    const second = envelope(
      await agboss(
        ["holds", "list", ...BASE, "--limit", "1", "--cursor", first.nextCursor ?? "", "--json"],
        CWD,
        ENV,
      ),
    ).result as Listed;
    expect(second.items.map((one) => one.executionId)).toEqual(["run-b"]);
    const byReason = envelope(
      await agboss(
        ["holds", "list", ...BASE, "--reason", "required-input-missing", "--json"],
        CWD,
        ENV,
      ),
    ).result as Listed;
    expect(byReason.items.map((one) => one.executionId)).toEqual(["run-b"]);
  });

  it("lift and cancel refuse a change nobody confirmed: exit 2 without --dry-run or --yes, whatever the terminal", async () => {
    const lift = await agboss(["holds", "lift", ...BASE], CWD, ENV);
    const cancel = await agboss(["holds", "cancel", ...BASE, "--json"], CWD, ENV);

    expect(lift.code).toBe(2);
    expect(`${lift.stdout}${lift.stderr}`).toContain("--dry-run");
    expect(cancel.code).toBe(2);
    expect(envelope(cancel)).toMatchObject({
      ok: false,
      error: { code: "usage.confirmation-required" },
    });
  });

  it("a bad --reason or --limit is a usage error; --tenant and --all-tenants together too", async () => {
    expect((await agboss(["holds", "list", ...BASE, "--reason", "nope"], CWD, ENV)).code).toBe(2);
    expect((await agboss(["holds", "list", ...BASE, "--limit", "0"], CWD, ENV)).code).toBe(2);
    expect(
      (await agboss(["holds", "list", ...BASE, "--tenant", "a", "--all-tenants"], CWD, ENV)).code,
    ).toBe(2);
    expect(
      (await agboss(["holds", "list", ...BASE, "--thread", "t", "--all-tenants"], CWD, ENV)).code,
    ).toBe(2);
  });

  it("lift --dry-run changes nothing; lift --yes --build lifts that build's executions only", async () => {
    const dry = envelope(await agboss(["holds", "lift", ...BASE, "--dry-run", "--json"], CWD, ENV));
    expect(dry.result).toMatchObject({ dryRun: true, matched: 2, changed: 2 });
    const still = envelope(await agboss(["holds", "list", ...BASE, "--json"], CWD, ENV))
      .result as Listed;
    expect(still.items).toHaveLength(2);

    const lifted = envelope(
      await agboss(["holds", "lift", ...BASE, "--build", "bad-build", "--yes", "--json"], CWD, ENV),
    );

    expect(lifted.result).toMatchObject({ dryRun: false, matched: 1, changed: 1 });
    const left = envelope(await agboss(["holds", "list", ...BASE, "--json"], CWD, ENV))
      .result as Listed;
    expect(left.items.map((one) => one.executionId)).toEqual(["run-b"]);
  });
});

const NO_COMPATIBLE_BUILD: string = HoldReason.NoCompatibleBuild;
const GROUP_CWD = mkdtempSync(join(tmpdir(), "agboss-holds-groups-"));
const GROUP_ENV = { ...ENV, AGBOSS_SQLITE_TEST_PATH: join(GROUP_CWD, "app.db") };

interface Group {
  readonly reason: string;
  readonly heldByBuildId?: string;
  readonly count: number;
  readonly oldestHeldAt: string;
  readonly oldestAgeMs: number;
  readonly recommendedAction: string;
  readonly recommendedCommand: string;
}

/** Holds of every reason on one file: two trees on one build for one reason, one with no build. */
async function seededAllReasons(): Promise<void> {
  const app = await createAppWith(SqliteCheckoutApplication, {
    registersBuild: true,
    processEnv: GROUP_ENV,
  });
  try {
    const leases = app.resolve(ExecutionLeaseRepository);
    const rows: readonly [string, HoldReason, string | undefined][] = [
      ["g-1", HoldReason.NoCompatibleBuild, "build-v2"],
      ["g-2", HoldReason.NoCompatibleBuild, "build-v2"],
      ["g-3", HoldReason.ModelSnapshotMismatch, "build-v3"],
      ["g-4", HoldReason.RestoredValueInvalid, "build-v2"],
      ["g-5", HoldReason.CheckpointUnreadable, undefined],
      ["g-6", HoldReason.RequiredInputMissing, "build-v1"],
      ["g-7", HoldReason.AnswerNotTaken, "build-v2"],
      ["g-8", HoldReason.TakeoverLimit, "build-v2"],
      ["g-9", HoldReason.TakeoverCeiling, "build-v3"],
      ["g-10", HoldReason.EffectOutcomeUnknown, "build-v2"],
      ["g-11", HoldReason.VariantUnavailable, "build-v2"],
    ];
    for (const [rootExecutionId, reason, heldByBuildId] of rows)
      await leases.raiseFrameworkHold(
        { tenantId: "default", rootExecutionId },
        { reason, ...(heldByBuildId === undefined ? {} : { heldByBuildId }) },
      );
  } finally {
    await app.close();
  }
}

describe("#1552 AC3: agboss holds list groups", () => {
  it("--reason accepts every HoldReason value, derived from the enum, and still rejects an unknown one", async () => {
    await seededAllReasons();

    // a hold of a newer build's reason (#1851): none was seeded, so the filter is accepted and lists nothing
    for (const reason of Object.values(HoldReason)) {
      const run = await agboss(
        ["holds", "list", ...BASE, "--reason", reason, "--json"],
        GROUP_CWD,
        GROUP_ENV,
      );
      expect(run.code).toBe(0);
      const items = (envelope(run).result as Listed).items;
      const isSeeded = reason !== HoldReason.Unrecognised;
      expect(new Set(items.map((one) => one.reason))).toEqual(new Set(isSeeded ? [reason] : []));
    }
    for (const verb of ["lift", "cancel"]) {
      const run = await agboss(
        [
          "holds",
          verb,
          ...BASE,
          "--reason",
          HoldReason.ModelSnapshotMismatch,
          "--dry-run",
          "--json",
        ],
        GROUP_CWD,
        GROUP_ENV,
      );
      expect(run.code).toBe(0);
      expect(envelope(run).result).toMatchObject({ dryRun: true, matched: 1 });
    }
    expect(
      (await agboss(["holds", "list", ...BASE, "--reason", "nope"], GROUP_CWD, GROUP_ENV)).code,
    ).toBe(2);
  });

  it("--json keeps items and adds groups by (reason, build) with count, oldest and the recommendation", async () => {
    const result = envelope(
      await agboss(["holds", "list", ...BASE, "--all-tenants", "--json"], GROUP_CWD, GROUP_ENV),
    ).result as Listed & { readonly groups: readonly Group[] };

    expect(result.items).toHaveLength(11);
    expect(result.groups.map((one) => [one.reason, one.heldByBuildId, one.count])).toEqual([
      [HoldReason.CheckpointUnreadable, undefined, 1],
      [HoldReason.RequiredInputMissing, "build-v1", 1],
      [HoldReason.RestoredValueInvalid, "build-v2", 1],
      [HoldReason.NoCompatibleBuild, "build-v2", 2],
      [HoldReason.ModelSnapshotMismatch, "build-v3", 1],
      [HoldReason.VariantUnavailable, "build-v2", 1],
      [HoldReason.EffectOutcomeUnknown, "build-v2", 1],
      [HoldReason.AnswerNotTaken, "build-v2", 1],
      [HoldReason.TakeoverLimit, "build-v2", 1],
      [HoldReason.TakeoverCeiling, "build-v3", 1],
    ]);
    const heldAt = (reason: string): (string | undefined)[] =>
      result.items
        .filter((one) => one.reason === reason)
        .map((one) => one.heldAt)
        .sort();
    const noBuild = result.groups.find((one) => one.reason === NO_COMPATIBLE_BUILD);
    expect(noBuild?.oldestHeldAt).toBe(heldAt(HoldReason.NoCompatibleBuild)[0]);
    expect(noBuild?.oldestAgeMs).toBeGreaterThanOrEqual(0);
    expect(noBuild?.recommendedCommand).toBe(
      `agboss holds lift --reason no-compatible-build --build build-v2 --all-tenants ${BASE.join(" ")} --dry-run`,
    );
    expect(noBuild?.recommendedAction).toContain("agboss snapshots activate --build");
    for (const group of result.groups)
      expect(group.recommendedCommand).toMatch(/^agboss holds lift --reason \S+ .*--dry-run$/u);
  });

  it("text mode renders a section per group: header with build and count, the recommendation, the command, then the executions", async () => {
    const run = await agboss(
      ["holds", "list", ...BASE, "--tenant", "default"],
      GROUP_CWD,
      GROUP_ENV,
    );

    expect(run.code).toBe(0);
    expect(run.stdout).toContain("held: 11");
    expect(run.stdout).toMatch(
      /no-compatible-build {2}build build-v2 {2}2 held {2}oldest \d+[smhd]/u,
    );
    expect(run.stdout).toMatch(/checkpoint-unreadable {2}build unknown build {2}1 held/u);
    expect(run.stdout).toContain(
      `run: agboss holds lift --reason model-snapshot-mismatch --build build-v3 --tenant default ${BASE.join(" ")} --dry-run`,
    );
    expect(run.stdout).toContain(
      `run: agboss holds lift --reason checkpoint-unreadable --tenant default ${BASE.join(" ")} --dry-run`,
    );
    expect(run.stdout).toContain(
      "recommended: restore the PII secret that sealed the checkpoint (piiSecret / previousPiiSecret), then lift them; when the log's execution.held names an outbound call that was stored unsealed, no secret helps",
    );
    expect(run.stdout).toContain("g-1");
  });
});

describe("#1626: agboss holds --thread", () => {
  const cwd = mkdtempSync(join(tmpdir(), "agboss-holds-thread-"));
  const env = { ...ENV, AGBOSS_SQLITE_TEST_PATH: join(cwd, "app.db") };
  const result = async (...argv: readonly string[]): Promise<unknown> =>
    envelope(await agboss(["holds", ...argv, ...BASE, "--json"], cwd, env)).result;
  const heldIn = async (...scope: readonly string[]): Promise<readonly string[]> =>
    ((await result("list", ...scope)) as Listed).items.map((one) => one.executionId);

  beforeAll(async () => {
    const app = await createAppWith(SqliteCheckoutApplication, {
      processEnv: env,
      registersBuild: true,
    });
    try {
      for (const tenantId of ["default", "acme"])
        await app
          .resolve(ExecutionLeaseRepository)
          .raiseFrameworkHold(
            { tenantId, rootExecutionId: `run-${tenantId}` },
            { reason: HoldReason.CheckpointUnreadable },
          );
    } finally {
      await app.close();
    }
  });

  it.each([
    ["the default tenant", [], "run-default"],
    ["a named tenant", ["--tenant", "acme"], "run-acme"],
  ])(
    "list, lift and cancel of a thread of %s reach no other thread's held execution",
    async (_whose, scope, other) => {
      const thread = [...scope, "--thread", "another-thread"];

      expect(await heldIn(...thread)).toEqual([]);
      for (const change of ["lift", "cancel"])
        expect(await result(change, ...thread, "--yes"), change).toMatchObject({
          matched: 0,
          changed: 0,
        });

      expect(await heldIn(...scope)).toEqual([other]);
    },
  );

  it("a thread is one tenant's: list, lift and cancel refuse it with --all-tenants, and change nothing", async () => {
    for (const verb of [["list"], ["lift", "--yes"], ["cancel", "--yes"]]) {
      const argv = ["holds", ...verb, "--thread", "t-1", "--all-tenants", ...BASE, "--json"];
      const refused = await agboss(argv, cwd, env);

      expect(refused.code, verb.join(" ")).toBe(2);
      expect(envelope(refused)).toMatchObject({ error: { code: "usage.option-value" } });
    }

    expect([...(await heldIn("--all-tenants"))].sort()).toEqual(["run-acme", "run-default"]);
  });
});

/** Held executions of two threads, on two builds and for two reasons: every selector names some of them, two together fewer. */
async function seededThreads(env: NodeJS.ProcessEnv): Promise<void> {
  const app = await createAppWith(SqliteCheckoutApplication, {
    processEnv: env,
    registersBuild: true,
  });
  const [workflow, tenantId] = ["checkout-workflow", "default"];
  try {
    const records = app.resolve(ExecutionRecordRepository);
    for (const threadId of ["t-1", "t-2"])
      await records.createThread({ workflow, tenantId, threadId });
    for (const [runId, threadId, reason, heldByBuildId] of [
      ["t1-unread-b1", "t-1", HoldReason.CheckpointUnreadable, "b1"],
      ["t1-input-b1", "t-1", HoldReason.RequiredInputMissing, "b1"],
      ["t1-input-b2", "t-1", HoldReason.RequiredInputMissing, "b2"],
      ["t2-input-b1", "t-2", HoldReason.RequiredInputMissing, "b1"],
    ] as const) {
      await records.append({
        ...{ runId, threadId, tenantId, workflow, task: "check out", replyWith: "" },
        ...{ status: "paused", stopReason: "", route: [], steps: [], costUsd: usd(0) },
        ...{
          promptVersion: "v1",
          modelVersion: "m",
          replayOf: null,
          configVersion: null,
          configHash: null,
        },
      });
      await app
        .resolve(ExecutionLeaseRepository)
        .raiseFrameworkHold({ tenantId, rootExecutionId: runId }, { reason, heldByBuildId });
    }
  } finally {
    await app.close();
  }
}

describe("#1626 S1: agboss holds with several selectors, over a real store", () => {
  const INPUT = ["--reason", "required-input-missing"];
  const ALL = ["t1-input-b1", "t1-input-b2", "t1-unread-b1", "t2-input-b1"];
  let env: NodeJS.ProcessEnv;
  let cwd: string;
  beforeEach(async () => {
    cwd = mkdtempSync(join(tmpdir(), "agboss-holds-selectors-"));
    env = { ...ENV, AGBOSS_SQLITE_TEST_PATH: join(cwd, "app.db") };
    await seededThreads(env);
  });
  const result = async (...argv: readonly string[]): Promise<unknown> =>
    envelope(await agboss(["holds", ...argv, ...BASE, "--json"], cwd, env)).result;
  const idsOf = (listed: unknown): readonly string[] =>
    (listed as Listed).items.map((one) => one.executionId).sort();

  it.each([
    ["thread and reason", ["--thread", "t-1", ...INPUT], ["t1-input-b1", "t1-input-b2"]],
    ["thread and build", ["--thread", "t-1", "--build", "b1"], ["t1-input-b1", "t1-unread-b1"]],
    ["thread, reason and build", ["--thread", "t-1", ...INPUT, "--build", "b2"], ["t1-input-b2"]],
    ["reason and build", [...INPUT, "--build", "b1"], ["t1-input-b1", "t2-input-b1"]],
    ["execution and thread", ["--execution", "t1-input-b1", "--thread", "t-1"], ["t1-input-b1"]],
    ["execution of another thread", ["--execution", "t2-input-b1", "--thread", "t-1"], []],
    ["execution with another reason", ["--execution", "t1-unread-b1", ...INPUT], []],
    ["execution of another build", ["--execution", "t1-input-b1", "--build", "b2"], []],
  ])(
    "%s: list, lift and cancel take what all of them name, and nothing else",
    async (_what, selectors, expected) => {
      expect(idsOf(await result("list", ...selectors))).toEqual(expected);
      for (const verb of ["lift", "cancel"]) {
        const planned = await result(verb, ...selectors, "--dry-run");
        expect(idsOf(planned), verb).toEqual(expected);
      }

      expect(idsOf(await result("lift", ...selectors, "--yes"))).toEqual(expected);
      expect(idsOf(await result("list"))).toEqual(ALL.filter((id) => !expected.includes(id)));
    },
  );

  it("cancel of a thread's executions held for one reason leaves the thread's others held", async () => {
    expect(idsOf(await result("cancel", "--thread", "t-1", ...INPUT, "--yes"))).toEqual([
      "t1-input-b1",
      "t1-input-b2",
    ]);

    expect(idsOf(await result("list"))).toEqual(
      expect.arrayContaining(["t1-unread-b1", "t2-input-b1"]),
    );
  });
});
