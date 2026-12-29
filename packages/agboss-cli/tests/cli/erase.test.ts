/**
 * #1471 — `agboss erase tenant | owner | thread`: erasure by key behind the cancel fence, on a SQLite file. An
 * erasure needs `--dry-run` or its selector confirmed (`--confirm <selector>` or `--yes`): nothing is asked of a
 * pipe; a dry run changes nothing; the owner's trees are erased and another owner's are not.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExecutionLeaseRepository, ExecutionTreeRepository } from "@agboss/core";
import { createAppWith } from "@agboss/core/internal";
import { hours } from "@agboss/core/units";
import { SqliteCheckoutApplication } from "../../../agboss/tests/infrastructure/sqlite/fixtures/checkout.application.js";
import { agboss, envelope } from "./agboss.js";
import { PausedExecutionRepository } from "@agboss/core";
import { SqliteActorApplication } from "../../../agboss/tests/infrastructure/sqlite/fixtures/actor.application.js";
import { pauseOf } from "../../../agboss/src/testing/contracts/paused-execution-data.js";
import { ErasureKind } from "../../../agboss/src/infrastructure/execution-erasure.js";
import { skipErasureWaits } from "../../../agboss/tests/helpers/skipped-waits.js";
import { ActorKeyring } from "../../../agboss/src/infrastructure/actor-keys.js";

const APPLICATION = new URL(
  "../../../agboss/tests/infrastructure/sqlite/fixtures/checkout.application.ts",
  import.meta.url,
).pathname;
const CWD = mkdtempSync(join(tmpdir(), "agboss-erase-"));
const ENV = {
  AGBOSS_SQLITE_TEST_PATH: join(CWD, "app.db"),
  AGBOSS_SQLITE_TEST_IDEMPOTENCY: "erase-test-idempotency-secret-0123456789",
};
const BASE = ["--application", APPLICATION] as const;

beforeEach(skipErasureWaits);
afterEach(() => vi.restoreAllMocks());

interface Report {
  readonly status: string;
  readonly trees: { readonly total: number };
  readonly notices: readonly string[];
}

/** Two trees on the file, of two owners, each with a key of its tree. */
async function seeded(): Promise<void> {
  const app = await createAppWith(SqliteCheckoutApplication, {
    registersBuild: true,
    processEnv: ENV,
  });
  try {
    const leases = app.resolve(ExecutionLeaseRepository);
    const trees = app.resolve(ExecutionTreeRepository);
    for (const [id, ownerId, threadId] of [
      ["run-a", "u-1", "t-1"],
      ["run-b", "u-2", "t-2"],
    ] as const) {
      await leases.claimExecutionId({ executionId: id, tenantId: "default", ownerId, threadId });
      await trees.saveIfAbsentInTree({ tenantId: "default", rootExecutionId: id }, "key", id);
    }
  } finally {
    await app.close();
  }
}

/** The tree keys left on the file, by root. */
async function left(): Promise<readonly string[]> {
  const app = await createAppWith(SqliteCheckoutApplication, {
    registersBuild: true,
    processEnv: ENV,
  });
  try {
    const trees = app.resolve(ExecutionTreeRepository);
    const found = await Promise.all(
      ["run-a", "run-b"].map(async (id) =>
        (await trees.findByIdInTree({ tenantId: "default", rootExecutionId: id }, "key")) ===
        undefined
          ? []
          : [id],
      ),
    );
    return found.flat();
  } finally {
    await app.close();
  }
}

describe("#1621: the live forks of what is erased", () => {
  it("a dry run names their threads; one another instance is erasing exits 4 (erase.waiting-for-forks), and status shows it", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "agboss-erase-forks-"));
    const env = { ...ENV, AGBOSS_SQLITE_TEST_PATH: join(cwd, "app.db") };
    const app = await createAppWith(SqliteCheckoutApplication, {
      processEnv: env,
      registersBuild: true,
    });
    try {
      const leases = app.resolve(ExecutionLeaseRepository);
      const keys = { tenantId: "default" };
      await leases.claimExecutionId({ ...keys, executionId: "a", ownerId: "u-1", threadId: "t-a" });
      await leases.claimExecutionId({
        ...{ ...keys, executionId: "b", ownerId: "u-2", threadId: "t-b" },
        forkedFrom: { rootExecutionId: "a" },
      });
      await leases.openErasure({
        jobId: "theirs",
        selector: { kind: ErasureKind.Thread, tenantId: "default", threadId: "t-b" },
        options: "{}",
      });
      await leases.claimErasure("theirs", hours(1));
    } finally {
      await app.close();
    }
    const owner = ["erase", "owner", ...BASE, "--owner", "u-1"];

    const dry = await agboss([...owner, "--dry-run"], cwd, env);
    expect(dry.code).toBe(0);
    expect(dry.stdout + dry.stderr).toContain("fork thread t-b: would be erased with its source");

    const call = await agboss([...owner, "--yes", "--json"], cwd, env);
    expect(call.code).toBe(4);
    expect(envelope(call)).toMatchObject({
      ok: false,
      error: { code: "erase.waiting-for-forks" },
    });
    const { message } = (envelope(call) as { error: { message: string } }).error;
    expect(message).toContain("1 fork thread(s) made of it are not yet (t-b)");
    const jobId = /\(job (.+?)\)/u.exec(message)?.[1] ?? "";
    const status = envelope(await agboss(["erase", "status", jobId, ...BASE, "--json"], cwd, env));
    expect(status.result).toMatchObject({
      status: "waiting-for-forks",
      forks: [{ threadId: "t-b", jobId: "theirs", isErased: false }],
    });
  });
});

describe("#1471: agboss erase", () => {
  it("an erasure nobody confirmed is refused: exit 2 without --dry-run, --confirm or --yes, whatever the terminal", async () => {
    const refused = await agboss(["erase", "owner", ...BASE, "--owner", "u-1", "--json"], CWD, ENV);
    expect(refused.code).toBe(2);
    expect(envelope(refused)).toMatchObject({
      ok: false,
      error: { code: "usage.confirmation-required" },
    });
    expect((await agboss(["erase", "tenant", ...BASE, "--tenant", "default"], CWD, ENV)).code).toBe(
      2,
    );
  });

  it("a --confirm naming another selector, or an owner with no --owner, is a usage error", async () => {
    const wrong = await agboss(
      ["erase", "owner", ...BASE, "--owner", "u-1", "--confirm", "owner:default/u-9"],
      CWD,
      ENV,
    );
    expect(wrong.code).toBe(2);
    expect((await agboss(["erase", "owner", ...BASE, "--dry-run"], CWD, ENV)).code).toBe(2);
  });

  it.each([["--yes"], ["--dry-run"]])(
    "#1609: erase tenant %s without --tenant erases nothing: the tenant is never assumed",
    async (flag) => {
      const call = await agboss(["erase", "tenant", ...BASE, flag, "--json"], CWD, ENV);

      expect(call.code).toBe(2);
      expect(envelope(call)).toMatchObject({ error: { code: "usage.missing-argument" } });
    },
  );

  it("--dry-run reports what the selector reaches and changes nothing", async () => {
    await seeded();
    const dry = envelope(
      await agboss(["erase", "owner", ...BASE, "--owner", "u-1", "--dry-run", "--json"], CWD, ENV),
    );
    expect(dry.result as Report).toMatchObject({ status: "dry-run", trees: { total: 1 } });
    expect(await left()).toEqual(["run-a", "run-b"]);
  });

  it("an owner's erasure erases that owner's trees and no other's, and says what an owner does not select", async () => {
    const call = await agboss(
      ["erase", "owner", ...BASE, "--owner", "u-1", "--confirm", "owner:default/u-1", "--json"],
      CWD,
      ENV,
    );
    const done = envelope(call);
    const report = done.result as Report;
    expect(report).toMatchObject({ status: "completed", trees: { total: 1 } });
    expect(report.notices.join(" ")).toContain("actor selector");
    expect(call.stderr).toContain("answers 30 s after");
    expect(await left()).toEqual(["run-b"]);
  });

  it("an owner nobody knows is a report of zeros; a tenant's erasure (--yes) erases the rest", async () => {
    const none = envelope(
      await agboss(["erase", "owner", ...BASE, "--owner", "nobody", "--yes", "--json"], CWD, ENV),
    );
    expect(none.result as Report).toMatchObject({ status: "completed", trees: { total: 0 } });
    const all = await agboss(
      ["erase", "tenant", ...BASE, "--tenant", "default", "--yes", "--json"],
      CWD,
      ENV,
    );
    expect(envelope(all).result as Report).toMatchObject({ status: "completed" });
    expect(await left()).toEqual([]);
  });
  it("status shows a completed request by its job id; an id nobody opened is erase.unknown-job (exit 3)", async () => {
    const done = envelope(
      await agboss(["erase", "owner", ...BASE, "--owner", "u-3", "--yes", "--json"], CWD, ENV),
    ).result as Report & { readonly jobId: string };
    const shown = envelope(
      await agboss(["erase", "status", done.jobId, ...BASE, "--json"], CWD, ENV),
    );
    expect(shown.result as Report).toMatchObject({ status: "completed", jobId: done.jobId });
    const unknown = await agboss(["erase", "status", "nobody", ...BASE, "--json"], CWD, ENV);
    expect(unknown.code).toBe(3);
    expect(envelope(unknown)).toMatchObject({ ok: false, error: { code: "erase.unknown-job" } });
  });

  it("cancel needs --yes or --dry-run, refuses a completed request (exit 4), and calls off a blocked one", async () => {
    const done = envelope(
      await agboss(["erase", "owner", ...BASE, "--owner", "u-4", "--yes", "--json"], CWD, ENV),
    ).result as Report & { readonly jobId: string };
    const unconfirmed = await agboss(["erase", "cancel", done.jobId, ...BASE, "--json"], CWD, ENV);
    expect(unconfirmed.code).toBe(2);
    expect(envelope(unconfirmed)).toMatchObject({ error: { code: "usage.confirmation-required" } });
    const refused = await agboss(
      ["erase", "cancel", done.jobId, ...BASE, "--yes", "--json"],
      CWD,
      ENV,
    );
    expect(refused.code).toBe(4);
    expect(envelope(refused)).toMatchObject({ error: { code: "erase.cannot-cancel" } });

    const app = await createAppWith(SqliteCheckoutApplication, {
      registersBuild: true,
      processEnv: ENV,
    });
    try {
      const leases = app.resolve(ExecutionLeaseRepository);
      await leases.openErasure({
        jobId: "blocked-job",
        selector: { kind: "owner" as never, tenantId: "default", ownerId: "u-5" },
        options: "{}",
      });
      // a runner of another instance holds it: the CLI's own recovery sweep leaves a held job alone
      await leases.claimErasure("blocked-job", hours(1));
    } finally {
      await app.close();
    }
    const dry = envelope(
      await agboss(["erase", "cancel", "blocked-job", ...BASE, "--dry-run", "--json"], CWD, ENV),
    );
    expect(dry.result as Report).toMatchObject({ status: "running" });
    const cancelled = envelope(
      await agboss(["erase", "cancel", "blocked-job", ...BASE, "--yes", "--json"], CWD, ENV),
    );
    expect(cancelled.result as Report).toMatchObject({ status: "cancelled" });
    const after = envelope(
      await agboss(["erase", "status", "blocked-job", ...BASE, "--json"], CWD, ENV),
    );
    expect(after.result as Report).toMatchObject({ status: "cancelled" });
  });
});

describe("#1471: agboss erase actor", () => {
  const ACTOR_APPLICATION = new URL(
    "../../../agboss/tests/infrastructure/sqlite/fixtures/actor.application.ts",
    import.meta.url,
  ).pathname;
  const ACTOR_CWD = mkdtempSync(join(tmpdir(), "agboss-erase-actor-"));
  const ACTOR_ENV = {
    AGBOSS_SQLITE_TEST_PATH: join(ACTOR_CWD, "app.db"),
    AGBOSS_SQLITE_TEST_IDEMPOTENCY: "erase-test-idempotency-secret-0123456789",
    AGBOSS_SQLITE_TEST_ANONYMISATION: "erase-test-anonymisation-secret-0123456789",
  };
  const KEYED = ["--application", ACTOR_APPLICATION] as const;

  /** Pauses of the tenant, each assigned to the given ids. */
  async function pausesAssigned(...assigned: readonly (readonly string[])[]): Promise<void> {
    const app = await createAppWith(SqliteActorApplication, {
      registersBuild: true,
      processEnv: ACTOR_ENV,
    });
    try {
      const pauses = app.resolve(PausedExecutionRepository);
      for (const [at, assignees] of assigned.entries())
        await pauses.findOrCreateByStepKey({
          ...pauseOf(`p-${String(at)}`, `run-1:s:1:${String(at)}`),
          assignees,
        });
    } finally {
      await app.close();
    }
  }

  async function assigneesOf(pauseId: string): Promise<readonly string[] | undefined> {
    const app = await createAppWith(SqliteActorApplication, {
      registersBuild: true,
      processEnv: ACTOR_ENV,
    });
    try {
      return (
        await app.resolve(PausedExecutionRepository).findByTenantIdAndPauseId("default", pauseId)
      )?.assignees;
    } finally {
      await app.close();
    }
  }

  it("an actor request nobody confirmed is refused; one on an application with no key fails closed (exit 3)", async () => {
    const refused = await agboss(
      ["erase", "actor", ...KEYED, "--actor", "emp-7", "--json"],
      ACTOR_CWD,
      ACTOR_ENV,
    );
    expect(refused.code).toBe(2);
    expect(envelope(refused)).toMatchObject({ error: { code: "usage.confirmation-required" } });
    expect(
      (await agboss(["erase", "actor", ...KEYED, "--dry-run"], ACTOR_CWD, ACTOR_ENV)).code,
    ).toBe(2);
    const keyless = await agboss(
      ["erase", "actor", ...BASE, "--actor", "emp-7", "--yes", "--json"],
      CWD,
      ENV,
    );
    expect(keyless.code).toBe(3);
    expect(envelope(keyless)).toMatchObject({ error: { code: "erase.no-anonymisation-key" } });
  });

  it("an actor that is the one assignee of an open pause refuses (exit 4) and names the pauses; a dry run changes nothing", async () => {
    await pausesAssigned(["emp-7"], ["emp-7", "emp-8"]);
    const refused = await agboss(
      ["erase", "actor", ...KEYED, "--actor", "emp-7", "--yes", "--json"],
      ACTOR_CWD,
      ACTOR_ENV,
    );
    expect(refused.code).toBe(4);
    expect(envelope(refused)).toMatchObject({
      error: { code: "erase.blocked-by-open-pauses", details: { pauseIds: ["p-0"] } },
    });
    expect(await assigneesOf("p-0")).toStrictEqual(["emp-7"]);
    const dry = envelope(
      await agboss(
        ["erase", "actor", ...KEYED, "--actor", "emp-7", "--dry-run", "--json"],
        ACTOR_CWD,
        ACTOR_ENV,
      ),
    );
    expect(dry.result).toMatchObject({ status: "dry-run" });
    expect(await assigneesOf("p-1")).toStrictEqual(["emp-7", "emp-8"]);
  });

  it("anonymises the actor where another assignee remains, and the report names the pseudonym, never the id", async () => {
    const done = await agboss(
      [
        "erase",
        "actor",
        ...KEYED,
        "--actor",
        "emp-8",
        "--confirm",
        "actor:default/emp-8",
        "--json",
      ],
      ACTOR_CWD,
      ACTOR_ENV,
    );
    expect(done.code).toBe(0);
    const report = envelope(done).result as {
      status: string;
      selector: { actorPseudonym: string };
    };
    expect(report.status).toBe("completed");
    expect(report.selector.actorPseudonym).toMatch(/^anon:[0-9a-f]{32}$/);
    expect(done.stdout).not.toContain("emp-8");
    expect(await assigneesOf("p-1")).toStrictEqual(["emp-7", report.selector.actorPseudonym]);
  });

  it("L7: the id of an actor is never echoed: not in a refusal, a wrong --confirm or the next command", async () => {
    const refused = await agboss(
      ["erase", "actor", ...KEYED, "--actor", "emp-secret-1", "--json"],
      ACTOR_CWD,
      ACTOR_ENV,
    );
    const wrong = await agboss(
      [
        "erase",
        "actor",
        ...KEYED,
        "--actor",
        "emp-secret-1",
        "--confirm",
        "actor:default/emp-secret-2",
        "--json",
      ],
      ACTOR_CWD,
      ACTOR_ENV,
    );
    for (const call of [refused, wrong]) {
      expect(call.code).toBe(2);
      expect(call.stdout + call.stderr).not.toContain("emp-secret");
    }
    expect((envelope(refused) as { error: { nextCommand: string } }).error.nextCommand).toContain(
      "--actor <actor-id>",
    );
  });

  it("M5: a request another instance runs is not a success: it says running with its job id and exits 4", async () => {
    const keyring = new ActorKeyring({ key: ACTOR_ENV.AGBOSS_SQLITE_TEST_ANONYMISATION });
    const app = await createAppWith(SqliteActorApplication, {
      registersBuild: true,
      processEnv: ACTOR_ENV,
    });
    try {
      const leases = app.resolve(ExecutionLeaseRepository);
      const rewrites = keyring.rewritesOf("default", "emp-5", {
        pseudonym: keyring.pseudonymOf("default", "emp-5"),
        anonymiseOrgId: false,
      });
      await leases.openErasure({
        jobId: "held-actor-job",
        selector: {
          kind: ErasureKind.Actor,
          tenantId: "default",
          lookupHash: rewrites[0].lookupHash,
        },
        options: "{}",
        actor: { sealedActorId: keyring.seal("emp-5", "held-actor-job"), rewrites },
      });
      // a runner of another instance holds it
      await leases.claimErasure("held-actor-job", hours(1));
    } finally {
      await app.close();
    }
    const call = await agboss(
      ["erase", "actor", ...KEYED, "--actor", "emp-5", "--yes", "--json"],
      ACTOR_CWD,
      ACTOR_ENV,
    );
    expect(call.code).toBe(4);
    expect(envelope(call)).toMatchObject({
      ok: false,
      error: {
        code: "erase.running",
        nextCommand: `agboss erase status held-actor-job ${KEYED.join(" ")}`,
      },
    });
    expect((envelope(call) as { error: { message: string } }).error.message).toContain(
      "running (job held-actor-job)",
    );
    expect(call.stdout + call.stderr).not.toContain("emp-5");
  });
});
