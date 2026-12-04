/**
 * #1471 — `agboss erase tenant | owner | thread`: erasure by key behind the cancel fence, on a SQLite file. An
 * erasure needs `--dry-run` or its selector confirmed (`--confirm <selector>` or `--yes`): nothing is asked of a
 * pipe; a dry run changes nothing; the owner's trees are erased and another owner's are not.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ExecutionLeaseRepository, ExecutionTreeRepository } from "@agboss/core";
import { createAppWith } from "@agboss/core/internal";
import { hours } from "@agboss/core/units";
import { SqliteCheckoutApplication } from "../../../agboss/tests/infrastructure/sqlite/fixtures/checkout.application.js";
import { agboss, envelope } from "./agboss.js";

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

interface Report {
  readonly status: string;
  readonly trees: { readonly total: number };
  readonly notices: readonly string[];
}

/** Two trees on the file, of two owners, each with a key of its tree. */
async function seeded(): Promise<void> {
  const app = await createAppWith(SqliteCheckoutApplication, { processEnv: ENV });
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
  const app = await createAppWith(SqliteCheckoutApplication, { processEnv: ENV });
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

describe("#1471: agboss erase", () => {
  it("an erasure nobody confirmed is refused: exit 2 without --dry-run, --confirm or --yes, whatever the terminal", async () => {
    const refused = await agboss(["erase", "owner", ...BASE, "--owner", "u-1", "--json"], CWD, ENV);
    expect(refused.code).toBe(2);
    expect(envelope(refused)).toMatchObject({
      ok: false,
      error: { code: "usage.confirmation-required" },
    });
    expect((await agboss(["erase", "tenant", ...BASE], CWD, ENV)).code).toBe(2);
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

  it("--dry-run reports what the selector reaches and changes nothing", async () => {
    await seeded();
    const dry = envelope(
      await agboss(["erase", "owner", ...BASE, "--owner", "u-1", "--dry-run", "--json"], CWD, ENV),
    );
    expect(dry.result as Report).toMatchObject({ status: "dry-run", trees: { total: 1 } });
    expect(await left()).toEqual(["run-a", "run-b"]);
  });

  it("an owner's erasure erases that owner's trees and no other's, and says what an owner does not select", async () => {
    const done = envelope(
      await agboss(
        ["erase", "owner", ...BASE, "--owner", "u-1", "--confirm", "owner:default/u-1", "--json"],
        CWD,
        ENV,
      ),
    );
    const report = done.result as Report;
    expect(report).toMatchObject({ status: "completed", trees: { total: 1 } });
    expect(report.notices.join(" ")).toContain("actor selector");
    expect(await left()).toEqual(["run-b"]);
  });

  it("an owner nobody knows is a report of zeros; a tenant's erasure (--yes) erases the rest", async () => {
    const none = envelope(
      await agboss(["erase", "owner", ...BASE, "--owner", "nobody", "--yes", "--json"], CWD, ENV),
    );
    expect(none.result as Report).toMatchObject({ status: "completed", trees: { total: 0 } });
    const all = await agboss(["erase", "tenant", ...BASE, "--yes", "--json"], CWD, ENV);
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

    const app = await createAppWith(SqliteCheckoutApplication, { processEnv: ENV });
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
