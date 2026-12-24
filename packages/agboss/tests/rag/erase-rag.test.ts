/**
 * #1471 (ADR-0037): a knowledge base is erased by its scope — a `Tenant` source's passages with the tenant, an
 * `Owner` source's with its owner or the tenant, a `Custom` source's with the tenant; `Shared` never; a thread
 * reaches none. A source that keeps passages and cannot delete them refuses the request before anything changes.
 * `SqliteFtsRagSource` deletes the scope's chunks and files in one transaction.
 */
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { eraseDataIn } from "../../src/app/erase-data.js";
import { ErasureError } from "../../src/app/erase-scope.js";
import type { EraseSurface } from "../../src/app/erase-surface.js";
import type { RagTarget } from "../../src/app/erase-rags.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { RagScope } from "../../src/rag/types.js";
import { RagSource } from "../../src/rag/rag-source.js";
import type { RagDeleteOptions } from "../../src/rag/types.js";
import { SqliteFtsRagSource } from "../../src/rag/sqlite-fts.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { storeClockOf } from "../helpers/store-clock.js";
import { index } from "./access.js";

class Recording extends RagSource {
  readonly deleted: RagDeleteOptions[] = [];
  protected override retrieve() {
    return { results: [] };
  }
  protected override deleteScope(options: RagDeleteOptions): number {
    this.deleted.push(options);
    return 3;
  }
}

class Forgetful extends RagSource {
  protected override retrieve() {
    return { results: [] };
  }
}

function surfaceWith(rags: readonly RagTarget[]): EraseSurface {
  const clock = new VirtualClock();
  const leases = new InMemoryExecutionLeaseRepository(
    storeClockOf(clock),
    applicationContextOf({
      name: "rag-erase",
      version: "1.0.0",
      instanceId: "i-1",
      startedAt: new Date(0),
      profiles: ["test"],
    }),
    new InMemoryDatabase(),
  );
  let jobs = 0;
  return {
    leases,
    stores: {},
    control: undefined,
    clock: {
      now: () => clock.now(),
      monotonicNow: () => clock.monotonicNow(),
      sleep: (delay) => clock.advance(delay),
    },
    newJobId: () => `job-${String((jobs += 1))}`,
    rags,
  };
}

const rag = (name: string, scope: RagScope, source: object): RagTarget => ({ name, scope, source });

describe("#1471: erasing the knowledge bases", () => {
  it("a tenant's erasure reaches Tenant (its own id), Owner and Custom sources, never Shared", async () => {
    const tenant = new Recording();
    const owner = new Recording();
    const custom = new Recording();
    const shared = new Recording();
    const report = await eraseDataIn(
      surfaceWith([
        rag("tenant-rag", RagScope.Tenant, tenant),
        rag("owner-rag", RagScope.Owner, owner),
        rag("custom-rag", RagScope.Custom, custom),
        rag("shared-rag", RagScope.Shared, shared),
      ]),
      { tenantId: "acme" },
    );
    expect(tenant.deleted).toStrictEqual([
      { tenantId: "acme", scopeId: "acme", scope: RagScope.Tenant },
    ]);
    expect(owner.deleted).toStrictEqual([{ tenantId: "acme", scope: RagScope.Owner }]);
    expect(custom.deleted).toStrictEqual([{ tenantId: "acme", scope: RagScope.Custom }]);
    expect(shared.deleted).toStrictEqual([]);
    expect(report.stores["rag:owner-rag"]?.erased).toStrictEqual({ "owner-rag": 3 });
    expect(report.stores["rag:shared-rag"]).toBeUndefined();
  });

  it("an owner's erasure reaches the owner's scope only; a Custom source is reported as not selected", async () => {
    const tenant = new Recording();
    const owner = new Recording();
    const custom = new Recording();
    const report = await eraseDataIn(
      surfaceWith([
        rag("tenant-rag", RagScope.Tenant, tenant),
        rag("owner-rag", RagScope.Owner, owner),
        rag("custom-rag", RagScope.Custom, custom),
      ]),
      { tenantId: "acme", ownerId: "u-1" },
    );
    expect(owner.deleted).toStrictEqual([
      { tenantId: "acme", scopeId: "u-1", scope: RagScope.Owner },
    ]);
    expect(tenant.deleted).toStrictEqual([]);
    expect(custom.deleted).toStrictEqual([]);
    expect(report.stores["rag:custom-rag"]?.notSelected).toStrictEqual(["custom-rag"]);
  });

  it("a thread's erasure reaches no knowledge base, and an Owner source is reported", async () => {
    const owner = new Recording();
    const report = await eraseDataIn(surfaceWith([rag("owner-rag", RagScope.Owner, owner)]), {
      tenantId: "acme",
      threadId: "t-1",
    });
    expect(owner.deleted).toStrictEqual([]);
    expect(report.stores["rag:owner-rag"]?.notSelected).toStrictEqual(["owner-rag"]);
  });

  it("a source that cannot delete refuses the request before anything changes", async () => {
    const owner = new Recording();
    const surface = surfaceWith([
      rag("owner-rag", RagScope.Owner, owner),
      rag("forgetful", RagScope.Tenant, new Forgetful()),
    ]);
    await expect(eraseDataIn(surface, { tenantId: "acme" })).rejects.toBeInstanceOf(ErasureError);
    expect(owner.deleted).toStrictEqual([]);
    expect(await surface.leases.unfinishedErasures(5)).toStrictEqual([]);
  });
});

describe("#1471: SqliteFtsRagSource deletes a scope", () => {
  it("one owner's chunks and files, or every scope of a tenant, and no other tenant's, no shared corpus", async () => {
    const root = await mkdtemp(join(tmpdir(), "fts-erase-"));
    await mkdir(join(root, "docs"));
    await writeFile(join(root, "docs", "a.md"), "Amber secret of the owner.");
    const path = join(root, "fts.sqlite");
    const source = new SqliteFtsRagSource({ directory: join(root, "docs"), path });
    const signal = new AbortController().signal;
    for (const [tenantId, scopeId] of [
      ["acme", "u-1"],
      ["acme", "u-2"],
      ["globex", "u-1"],
    ] as const)
      await index(source, { tenantId, scopeId, signal });
    await index(source, { signal });
    const count = (where: string): number => {
      const database = new DatabaseSync(path);
      try {
        const row = database.prepare(`SELECT COUNT(*) AS n FROM chunks WHERE ${where}`).get();
        return Number(row?.n);
      } finally {
        database.close();
      }
    };
    const scopes = (): number => count("1 = 1");
    expect(scopes()).toBe(4);

    const owner = rag("docs", RagScope.Owner, source);
    const one = await eraseDataIn(surfaceWith([owner]), {
      tenantId: "acme",
      ownerId: "u-1",
    });
    expect(one.stores["rag:docs"]?.erased).toStrictEqual({ docs: 1 });
    expect(scopes()).toBe(3);

    const all = await eraseDataIn(surfaceWith([owner]), { tenantId: "acme" });
    expect(all.stores["rag:docs"]?.erased).toStrictEqual({ docs: 1 });
    // globex's owner scope and the shared corpus remain
    expect(scopes()).toBe(2);
    expect(count("scope_id = ''")).toBe(1);
  });
});
