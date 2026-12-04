/**
 * #1458 AC5 — `agboss holds list | lift | cancel`: the executions the framework holds, listed a page at a time,
 * lifted or cancelled together. A change needs `--dry-run` or, where stdin is not a terminal, `--yes`; a dry run
 * changes nothing; a selection by reason and build; nothing is asked of a pipe.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ExecutionLeaseRepository, HoldReason } from "@agboss/core";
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
  readonly items: readonly { readonly executionId: string; readonly reason: string }[];
  readonly nextCursor: string | null;
}

/** Holds two trees on the file, as an instance that met a checkpoint no key opens would have. */
async function seeded(): Promise<void> {
  const app = await createAppWith(SqliteCheckoutApplication, { processEnv: ENV });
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
