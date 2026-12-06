/**
 * #1356 (shard `assembly-infra`): the listing of an application's execution history (`execution-listing.ts`) over a recording
 * store: what a query is refused for, what the store is asked (window, cursor, limit, tenant, workflow, statuses — the store
 * filters, #1030) and the cursor a page seals.
 */
import { describe, expect, it } from "vitest";
import { ValidationError } from "../../src/core/error-families/effect-errors.js";
import type { ExecutionsQuery } from "../../src/app/types.js";
import { queryHashOf, sealedCursor } from "../../src/app/query-cursor.js";
import {
  executionReadsOf,
  getExecutionIn,
  listExecutionsIn,
  type ExecutionListing,
} from "../../src/application/execution-listing.js";
import type { ExecutionHistoryRepository } from "../../src/infrastructure/execution-history.repository.js";

interface Call {
  readonly method: string;
  readonly query: Record<string, unknown>;
}

const rec = (workflow: string, status: string) => ({ workflow: { name: workflow }, status });

/** A history that records what it is asked and answers `page` (or throws `failure`). */
function historyOf(
  page: { items: unknown[]; nextCursor?: string } = { items: [] },
  failure?: unknown,
) {
  const calls: Call[] = [];
  const answer = async (method: string, query: unknown) => {
    await Promise.resolve();
    calls.push({ method, query: query as Record<string, unknown> });
    if (failure !== undefined) throw failure as Error;
    return page;
  };
  const history: ExecutionHistoryRepository = {
    query: (query: unknown) => answer("query", query),
    findByTenantIdAndExecutionId: (tenantId: string, executionId: string) =>
      answer("get", { tenantId, executionId }),
  } as never;
  return { history, calls };
}

type Query = ExecutionsQuery & ExecutionListing;
const list = (history: ExecutionHistoryRepository, query: Query) =>
  listExecutionsIn(history, query);

const refusal = async (call: Promise<unknown>) => {
  const error = await call.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(ValidationError.DtoInvalid);
  return (error as ValidationError.DtoInvalid).message;
};

const EMPTY_HASH = (scope: string | null) =>
  queryHashOf({ scope, from: null, to: null, workflow: null, status: null });

describe("#1356: a cursor and a limit are checked", () => {
  it.each([
    ["an empty text", ""],
    ["a number", 5],
  ])("%s is no cursor", async (_what, cursor) => {
    const { history, calls } = historyOf();

    expect(await refusal(list(history, { tenantId: "acme", cursor } as never))).toBe(
      "invalid ExecutionsQuery: cursor: a cursor is the nextCursor of a page before: a non-empty text",
    );
    expect(calls).toEqual([]);
  });

  it("a text that was never sealed is refused as given", async () => {
    const { history } = historyOf();

    expect(await refusal(list(history, { tenantId: "acme", cursor: "abc" }))).toBe(
      "invalid ExecutionsQuery: cursor: a cursor is the nextCursor of a page before, as it was given",
    );
  });

  it.each([0, 1001, 1.5, Number.NaN, "5"])("a limit of %s is refused", async (limit) => {
    const { history, calls } = historyOf();

    expect(await refusal(list(history, { tenantId: "acme", limit } as never))).toBe(
      "invalid ExecutionsQuery: limit: a page is a whole number of executions from 1 to 1000",
    );
    expect(calls).toEqual([]);
  });

  it.each([1, 1000])("a limit of %s is passed on to the store", async (limit) => {
    const { history, calls } = historyOf();

    await list(history, { tenantId: "acme", limit });

    expect(calls[0]?.query.limit).toBe(limit);
  });

  it("an unknown field is refused, naming the DTO", async () => {
    const { history } = historyOf();

    expect(await refusal(list(history, { tenantId: "acme", after: "x" } as never))).toMatch(
      /^invalid ExecutionsQuery: after/,
    );
  });

  it("an instant that is no instant is refused, naming its field, before any store is asked", async () => {
    const { history, calls } = historyOf();

    for (const field of ["startedAfter", "startedBefore"]) {
      expect(await refusal(list(history, { tenantId: "acme", [field]: "5" }))).toBe(
        `invalid ExecutionsQuery: ${field}: a valid Date, or an ISO 8601 text with its zone (2026-11-26T10:00:00Z)`,
      );
    }
    expect(calls).toEqual([]);
  });
});

describe("#1356: what the store is asked", () => {
  it("a tenant's listing: the whole time by default, no cursor and no limit unless given", async () => {
    const { history, calls } = historyOf();

    await list(history, { tenantId: "acme" });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("query");
    expect(calls[0]?.query).toStrictEqual({
      from: new Date(0),
      to: new Date("9999-12-31T23:59:59.999Z"),
      tenantId: "acme",
    });
  });

  it("a listing with no tenant reads the tenant `default`", async () => {
    const { history, calls } = historyOf();

    await list(history, {});

    expect(calls[0]?.query.tenantId).toBe("default");
  });

  it("allTenants reads across tenants, and no tenant is named to the store", async () => {
    const { history, calls } = historyOf();

    await list(history, { allTenants: true, tenantId: "acme" });

    expect(calls[0]?.method).toBe("query");
    expect(calls[0]?.query).toStrictEqual({
      from: new Date(0),
      to: new Date("9999-12-31T23:59:59.999Z"),
    });
  });

  it("allTenants: false is a tenant's listing", async () => {
    const { history, calls } = historyOf();

    await list(history, { allTenants: false, tenantId: "acme" });

    expect(calls[0]?.query.tenantId).toBe("acme");
  });

  it("checks tenantId as a key's text unless allTenants is true", async () => {
    const { history, calls } = historyOf();

    expect(await refusal(list(history, { tenantId: "" }))).toMatch(
      /^invalid TenantContext: tenantId:/,
    );
    expect(await refusal(list(history, { allTenants: false, tenantId: "" }))).toMatch(
      /^invalid TenantContext: tenantId:/,
    );
    expect(calls).toEqual([]);

    await list(history, { allTenants: true, tenantId: "" });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.query).not.toHaveProperty("tenantId");
  });

  it("the window, the cursor and the limit as given", async () => {
    const { history, calls } = historyOf();
    const hash = queryHashOf({
      scope: "acme",
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-02-01T00:00:00.000Z",
      workflow: null,
      status: null,
    });

    await list(history, {
      tenantId: "acme",
      startedAfter: new Date("2026-01-01T00:00:00Z"),
      startedBefore: "2026-02-01T00:00:00Z",
      cursor: sealedCursor("pos-7", hash),
      limit: 20,
    });

    expect(calls[0]?.query).toStrictEqual({
      from: new Date("2026-01-01T00:00:00Z"),
      to: new Date("2026-02-01T00:00:00Z"),
      cursor: "pos-7",
      limit: 20,
      tenantId: "acme",
    });
  });

  it("a store that refuses the cursor with a RangeError is refused as the store gave it", async () => {
    const { history } = historyOf(undefined, new RangeError("gone"));

    expect(await refusal(list(history, { tenantId: "acme" }))).toBe(
      "invalid ExecutionsQuery: cursor: a cursor is the nextCursor of a page before, as the store gave it",
    );
  });

  it("any other failure of the store is its own", async () => {
    const failure = new Error("down");
    const { history } = historyOf(undefined, failure);

    await expect(list(history, { tenantId: "acme" })).rejects.toBe(failure);
  });
});

describe("#1356: the cursor a page seals", () => {
  const page = { items: [], nextCursor: "next-1" };
  const nextOf = async (query: Query) => {
    const { history } = historyOf(page);
    return (await list(history, query)).nextCursor;
  };

  it("a page with no more is no cursor", async () => {
    const { history } = historyOf({ items: [] });

    expect(await list(history, { tenantId: "acme" })).toStrictEqual({ items: [] });
  });

  it("seals the store's position with the hash of the tenant, the window and the filters", async () => {
    expect(await nextOf({ tenantId: "acme" })).toBe(sealedCursor("next-1", EMPTY_HASH("acme")));
    expect(await nextOf({})).toBe(sealedCursor("next-1", EMPTY_HASH("default")));
    expect(await nextOf({ allTenants: true })).toBe(sealedCursor("next-1", EMPTY_HASH(null)));
    expect(
      await nextOf({
        tenantId: "acme",
        startedAfter: new Date("2026-01-01T00:00:00Z"),
        startedBefore: "2026-02-01T01:00:00+01:00",
        workflow: "offer-workflow",
        status: "failed",
      } as never),
    ).toBe(
      sealedCursor(
        "next-1",
        queryHashOf({
          scope: "acme",
          from: "2026-01-01T00:00:00.000Z",
          to: "2026-02-01T00:00:00.000Z",
          workflow: "offer-workflow",
          status: ["failed"],
        }),
      ),
    );
  });

  it("a status list hashes as the list, a lone status as a list of one", async () => {
    const list = await nextOf({ tenantId: "acme", status: ["failed", "completed"] } as never);

    expect(list).toBe(
      sealedCursor(
        "next-1",
        queryHashOf({
          scope: "acme",
          from: null,
          to: null,
          workflow: null,
          status: ["failed", "completed"],
        }),
      ),
    );
  });

  it("is opened by the same query, and by no other tenant, scope or filter", async () => {
    const cursor = await nextOf({ tenantId: "acme", workflow: "w" });
    const opened = historyOf();
    await list(opened.history, { tenantId: "acme", workflow: "w", cursor });

    expect(opened.calls[0]?.query.cursor).toBe("next-1");
    const other = historyOf();
    for (const query of [
      { tenantId: "globex", workflow: "w" },
      { tenantId: "acme", workflow: "x" },
      { tenantId: "acme" },
      { allTenants: true, workflow: "w" },
      { tenantId: "acme", workflow: "w", status: "failed" },
      { tenantId: "acme", workflow: "w", startedAfter: new Date(1000) },
      { tenantId: "acme", workflow: "w", startedBefore: new Date(1000) },
    ])
      expect(await refusal(list(other.history, { ...query, cursor } as never))).toBe(
        "invalid ExecutionsQuery: cursor: this cursor belongs to a query with other filters or another tenant: start again without it",
      );
    expect(other.calls).toEqual([]);
  });
});

describe("#1356: the filters the store applies, and a single execution", () => {
  it("passes the workflow and the statuses asked to the store, and keeps what it gives", async () => {
    const items = [rec("a", "failed"), rec("a", "completed"), rec("b", "failed")];
    const asked = async (query: unknown) => {
      const { history, calls } = historyOf({ items });
      const page = await list(history, query as Query);
      expect(page.items).toEqual(items);
      return calls[0]?.query;
    };

    expect(await asked({ tenantId: "t", workflow: "a" })).toMatchObject({ workflow: "a" });
    expect(await asked({ tenantId: "t", status: "failed" })).toMatchObject({ status: ["failed"] });
    expect(
      await asked({ tenantId: "t", workflow: "a", status: ["failed", "cancelled"] }),
    ).toMatchObject({ workflow: "a", status: ["failed", "cancelled"] });
    const bare = await asked({ tenantId: "t" });
    expect(bare).not.toHaveProperty("workflow");
    expect(bare).not.toHaveProperty("status");
  });

  it("getExecution reads a tenant's record, `default` when none is named", async () => {
    const named = historyOf();
    const bare = historyOf();
    const reads = executionReadsOf(bare.history);

    await getExecutionIn(named.history, "e-1", "acme");
    await reads.getExecution("e-2");
    await reads.getExecution("e-3", { tenantId: "globex" });
    await reads.listExecutions();

    expect(named.calls[0]).toEqual({
      method: "get",
      query: { tenantId: "acme", executionId: "e-1" },
    });
    expect(bare.calls.map(({ query }) => query)).toEqual([
      { tenantId: "default", executionId: "e-2" },
      { tenantId: "globex", executionId: "e-3" },
      expect.objectContaining({ tenantId: "default" }),
    ]);
  });
});
