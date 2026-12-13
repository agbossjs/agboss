import { expect } from "vitest";
import { RagScope } from "../../rag/types.js";
import type { RagSearchResultDto } from "../../rag/dto.js";
import {
  DOCS,
  liveSignal,
  TENANT_A,
  TENANT_B,
  textsOf,
  WIDE,
  type RagCaseContext,
  type RagContractCase,
} from "./rag-source-data.js";

/**
 * The cases a vector or hybrid source (#1519, #1551: `@agboss/postgres/rag`, `@agboss/opensearch`) keeps with
 * the reference `SqliteFtsRagSource`: every passage has the id `${source}#${chunkIndex}`, the same for the
 * same chunk on every retrieval and re-index — what a `RetrievalExpectation` names — and `deleteScope` erases
 * one scope of a tenant, or every scope of it (`scopeId` absent, `erase-rags.ts`), never another's.
 */

const PER_TENANT = [RagScope.Tenant, RagScope.Owner, RagScope.Custom] as const;
const EITHER = [...PER_TENANT, RagScope.Shared] as const;

/** `text` escaped for a regular expression. */
const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Each result's id by its text: the id a result of that chunk carries. */
const idsByText = (results: readonly RagSearchResultDto[]): Record<string, string | undefined> =>
  Object.fromEntries(results.map((result) => [result.text, result.id]));

const ids: RagContractCase = {
  scopes: EITHER,
  name: "#1519: every passage's id is `${source}#${chunkIndex}`, the same on every retrieval and after an unchanged re-index",
  run: async ({ fill, retrieve }) => {
    await fill(TENANT_A, DOCS);
    const ask = async () =>
      (await retrieve("leave", { topK: WIDE, scopeId: TENANT_A, signal: liveSignal() })).results;
    const first = await ask();

    expect(first.length).toBeGreaterThan(0);
    for (const result of first)
      expect(`${result.source}: ${result.id ?? "no id"}`).toMatch(
        new RegExp(`^${escaped(result.source)}: ${escaped(result.source)}#\\d+$`),
      );
    expect(idsByText(await ask())).toEqual(idsByText(first));
    await fill(TENANT_A, DOCS);
    expect(idsByText(await ask())).toEqual(idsByText(first));
  },
};

/** The source's `deleteScope`, or a failed case: a non-shared source keeps passages a person may have erased. */
function deleteScopeOf(
  context: RagCaseContext,
): NonNullable<RagCaseContext["source"]["deleteScope"]> {
  const { deleteScope } = context.source;
  if (deleteScope === undefined)
    throw new Error(
      "the source has no deleteScope: a source of a Tenant, Owner or Custom scope implements it (#1471), or an erasure fails closed",
    );
  return deleteScope;
}

/** The scopes a case fills: a tenant's own for `RagScope.Tenant`, two owners of one tenant and one of another otherwise. */
const scopesOf = (scope: RagScope) =>
  scope === RagScope.Tenant
    ? { erased: [TENANT_A, TENANT_A], sibling: undefined, other: [TENANT_B, TENANT_B] }
    : { erased: ["alice", TENANT_A], sibling: ["bob", TENANT_A], other: ["alice", TENANT_B] };

/** Fills each scope with its own passage about the vault; answers what each scope reads of it. */
async function filled(context: RagCaseContext) {
  const { erased, sibling, other } = scopesOf(context.scope);
  const all = [erased, sibling, other].filter((one): one is string[] => one !== undefined);
  for (const [scopeId = "", tenantId = ""] of all)
    await context.fill(
      scopeId,
      [{ source: "vault.md", text: `The vault of ${scopeId} in ${tenantId} holds plums.` }],
      tenantId,
    );
  const reads = async ([scopeId = "", tenantId = ""]: readonly string[]) =>
    textsOf(
      (
        await context.retrieve("vault plums", {
          topK: WIDE,
          scopeId,
          tenantId,
          signal: liveSignal(),
        })
      ).results,
    );
  // each scope read once before the erasure: a source that builds a scope on its first read has built it
  for (const scope of all) expect((await reads(scope)).length).toBeGreaterThan(0);
  return { erased, sibling, other, reads };
}

const deleteOne: RagContractCase = {
  scopes: PER_TENANT,
  name: "#1519: deleteScope of one scope erases its passages only — another scope of the tenant and the same id in another tenant stay",
  run: async (context) => {
    const deleteScope = deleteScopeOf(context);
    const { erased, sibling, other, reads } = await filled(context);
    const [scopeId = "", tenantId = ""] = erased;

    const deleted = await deleteScope({ tenantId, scopeId, scope: context.scope });

    expect(deleted, "how many passages went").toBeGreaterThan(0);
    expect(await reads(erased)).toEqual([]);
    if (sibling !== undefined) expect((await reads(sibling)).length).toBeGreaterThan(0);
    expect((await reads(other)).length).toBeGreaterThan(0);
  },
};

const deleteTenant: RagContractCase = {
  scopes: PER_TENANT,
  name: "#1519: deleteScope with no scopeId erases every scope of the tenant (a tenant's erasure), never another tenant's",
  run: async (context) => {
    const deleteScope = deleteScopeOf(context);
    const { erased, sibling, other, reads } = await filled(context);

    const deleted = await deleteScope({ tenantId: TENANT_A, scope: context.scope });

    expect(deleted).toBeGreaterThanOrEqual(sibling === undefined ? 1 : 2);
    expect(await reads(erased)).toEqual([]);
    if (sibling !== undefined) expect(await reads(sibling)).toEqual([]);
    expect((await reads(other)).length).toBeGreaterThan(0);
  },
};

/** The id and erasure cases, in the order the suite registers them. */
export const ID_AND_ERASURE_CASES: readonly RagContractCase[] = [ids, deleteOne, deleteTenant];
