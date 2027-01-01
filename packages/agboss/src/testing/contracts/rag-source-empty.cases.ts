import { expect } from "vitest";
import { RagScope } from "../../rag/types.js";
import {
  DOCS,
  liveSignal,
  TENANT_A,
  TENANT_B,
  WIDE,
  type ContractRetrievalAsk,
  type RagCaseContext,
  type RagContractCase,
} from "./rag-source-data.js";

/**
 * The cases that tell "never loaded" from "no match": a source's `isEmpty` answers by the scope's own documents, for
 * every retrieval it serves, whatever a query finds — what fails a step whose knowledge base nobody indexed
 * (`EmptyIndexPolicy`). A source with no `index` and no `isEmpty` (a search API) skips them.
 */

const PER_TENANT = [RagScope.Tenant, RagScope.Owner, RagScope.Custom] as const;
const EITHER = [...PER_TENANT, RagScope.Shared] as const;

const ASKS: readonly ContractRetrievalAsk[] = [
  { mode: "lexical" },
  { mode: "dense" },
  { mode: "hybrid" },
];

/** Why a source skips these cases: it keeps no index of its own and says nothing of one. */
const keepsNoIndex = ({ source }: RagCaseContext): string | undefined =>
  source.index === undefined && source.isEmpty === undefined
    ? "the source has neither index nor isEmpty: the framework cannot tell an empty index from no match"
    : undefined;

/** Whether the scope is empty for each retrieval the source serves, by its mode. */
async function emptyFor(
  { source, serves, policyOf }: RagCaseContext,
  scopeId: string,
  tenantId: string = scopeId,
): Promise<Readonly<Record<string, boolean>>> {
  const { isEmpty } = source;
  if (isEmpty === undefined)
    throw new Error(
      "the source has an index and no isEmpty: an index nobody built would read as no match ([rag.empty-check-missing])",
    );
  const answers: [string, boolean][] = [];
  for (const ask of ASKS.filter(serves))
    answers.push([
      ask.mode,
      await isEmpty({ tenantId, scopeId, retrieval: policyOf(ask), signal: liveSignal() }),
    ]);
  expect(answers.length, "the source serves a retrieval").toBeGreaterThan(0);
  return Object.fromEntries(answers);
}

/** The same answer for every retrieval the source serves. */
const all = (answers: Readonly<Record<string, boolean>>, isEmpty: boolean) =>
  Object.fromEntries(Object.keys(answers).map((mode) => [mode, isEmpty]));

const loaded: RagContractCase = {
  scopes: EITHER,
  skips: keepsNoIndex,
  name: "isEmpty: an index never built is empty; one with documents is not, whatever a query finds; one whose documents are all gone is empty again",
  run: async (context) => {
    const { fill, retrieve } = context;
    const never = await emptyFor(context, TENANT_A);
    expect(never, "never built").toEqual(all(never, true));

    await fill(TENANT_A, DOCS);
    const filled = await emptyFor(context, TENANT_A);
    expect(filled, "with documents").toEqual(all(filled, false));
    // a search that matches nothing leaves the answer as it is
    await retrieve("zyxwvut qponmlk", { topK: WIDE, scopeId: TENANT_A, signal: liveSignal() });
    expect(await emptyFor(context, TENANT_A), "after a query of no match").toEqual(filled);

    await fill(TENANT_A, []);
    expect(await emptyFor(context, TENANT_A), "every document removed").toEqual(never);
  },
};

const ownScope: RagContractCase = {
  scopes: PER_TENANT,
  skips: keepsNoIndex,
  name: "isEmpty: a scope is empty by its own documents only — another tenant's, and the same scope id in another tenant, do not fill it; an erased scope is empty",
  run: async (context) => {
    const { fill, scope, source } = context;
    const own =
      scope === RagScope.Tenant
        ? { scopeId: TENANT_A, tenantId: TENANT_A }
        : { scopeId: "alice", tenantId: TENANT_A };
    const other =
      scope === RagScope.Tenant
        ? { scopeId: TENANT_B, tenantId: TENANT_B }
        : { scopeId: "alice", tenantId: TENANT_B };
    await fill(other.scopeId, DOCS, other.tenantId);
    const before = await emptyFor(context, own.scopeId, own.tenantId);
    expect(before, "only another tenant has documents").toEqual(all(before, true));

    await fill(own.scopeId, DOCS, own.tenantId);
    const filled = await emptyFor(context, own.scopeId, own.tenantId);
    expect(filled, "with its own documents").toEqual(all(filled, false));
    if (source.deleteScope === undefined) return;
    await source.deleteScope({ ...own, scope });
    expect(await emptyFor(context, own.scopeId, own.tenantId), "erased").toEqual(before);
    expect(
      await emptyFor(context, other.scopeId, other.tenantId),
      "the other tenant's stay",
    ).toEqual(filled);
  },
};

/** The cases of an empty index, in the order the suite registers them. */
export const EMPTY_INDEX_CASES: readonly RagContractCase[] = [loaded, ownScope];
