/**
 * #1471 (ADR-0037) — which knowledge bases an erasure of each selector reaches, which it cannot reach by its key, what
 * it asks each to delete, and the refusal for a source that cannot.
 */
import { describe, expect, it } from "vitest";
import {
  erasedRag,
  notReachedRags,
  reachedRags,
  type RagTarget,
} from "../../src/app/erase-rags.js";
import { ErasureError } from "../../src/app/erase-scope.js";
import { ErasureKind, type ErasureScope } from "../../src/infrastructure/execution-erasure.js";
import { RagSource } from "../../src/rag/rag-source.js";
import { RagScope, type RagDeleteOptions } from "../../src/rag/types.js";

class Recording extends RagSource {
  readonly deleted: RagDeleteOptions[] = [];
  protected override retrieve() {
    return { results: [] };
  }
  protected override deleteScope(options: RagDeleteOptions): number {
    this.deleted.push(options);
    return 4;
  }
}

class Forgetful extends RagSource {
  protected override retrieve() {
    return { results: [] };
  }
}

const tenant: ErasureScope = { kind: ErasureKind.Tenant, tenantId: "acme" };
const owner: ErasureScope = { kind: ErasureKind.Owner, tenantId: "acme", ownerId: "u-1" };
const thread: ErasureScope = { kind: ErasureKind.Thread, tenantId: "acme", threadId: "t-1" };

const targets = (source: RagSource): RagTarget[] => [
  { name: "shared", scope: RagScope.Shared, source },
  { name: "tenant", scope: RagScope.Tenant, source },
  { name: "owner", scope: RagScope.Owner, source },
  { name: "custom", scope: RagScope.Custom, source },
];

const namesOf = (found: readonly RagTarget[]): string[] => found.map((one) => one.name);

describe("#1471: the knowledge bases an erasure reaches", () => {
  it.each([
    ["a tenant", tenant, ["tenant", "owner", "custom"], []],
    ["an owner", owner, ["owner"], ["owner", "custom"].slice(1)],
    ["a thread", thread, [], ["owner", "custom"]],
  ] as const)("%s reaches %j and cannot reach %j by its key", (_name, scope, reached, missed) => {
    const all = targets(new Recording());
    expect(namesOf(reachedRags(all, scope))).toStrictEqual(reached);
    expect(notReachedRags(all, scope)).toStrictEqual(missed);
  });

  it("names the sources the owner's key cannot reach: Custom only, and a thread's: Owner and Custom", () => {
    const all = targets(new Recording());
    expect(notReachedRags(all, owner)).toStrictEqual(["custom"]);
    expect(notReachedRags(all, thread)).toStrictEqual(["owner", "custom"]);
    expect(notReachedRags(all, tenant)).toStrictEqual([]);
  });

  it("refuses, naming the source and its class, one that holds passages for the selector and cannot delete them", () => {
    const all: RagTarget[] = [{ name: "docs", scope: RagScope.Tenant, source: new Forgetful() }];
    expect(() => reachedRags(all, tenant)).toThrow(
      new ErasureError(
        "the knowledge base docs (Forgetful) holds passages for this selector and cannot delete them: it has no deleteScope",
      ),
    );
    expect(reachedRags(all, thread)).toStrictEqual([]);
    expect(
      reachedRags([{ name: "docs", scope: RagScope.Shared, source: new Forgetful() }], tenant),
    ).toStrictEqual([]);
  });
});

describe("#1471: what an erasure asks a knowledge base to delete", () => {
  it("the tenant's own id for a Tenant source, the owner's for an Owner one, every scope of the tenant for Custom", async () => {
    const source = new Recording();
    const [shared, byTenant, byOwner, custom] = targets(source);
    const asked = async (target: RagTarget | undefined, scope: ErasureScope) =>
      await erasedRag(target ?? failed(), scope);
    expect(await asked(byTenant, tenant)).toStrictEqual({
      erased: { tenant: 4 },
      tombstoned: {},
      cleared: {},
      notSelected: [],
    });
    await asked(byOwner, tenant);
    await asked(byOwner, owner);
    await asked(custom, tenant);
    expect(source.deleted).toStrictEqual([
      { tenantId: "acme", scope: RagScope.Tenant, scopeId: "acme" },
      { tenantId: "acme", scope: RagScope.Owner },
      { tenantId: "acme", scope: RagScope.Owner, scopeId: "u-1" },
      { tenantId: "acme", scope: RagScope.Custom },
    ]);
    expect(await asked(shared, tenant)).toStrictEqual({
      erased: { shared: 0 },
      tombstoned: {},
      cleared: {},
      notSelected: [],
    });
    expect(await asked(byOwner, thread)).toStrictEqual({
      erased: { owner: 0 },
      tombstoned: {},
      cleared: {},
      notSelected: [],
    });
    expect(source.deleted).toHaveLength(4);
  });
});

function failed(): never {
  throw new Error("a target");
}
