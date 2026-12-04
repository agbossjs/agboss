/**
 * #1471 (ADR-0037) — the small helpers of the erasure engine: the JSON a job keeps, and the thread a start mints
 * (its keys go on the tree's fence row before the run moves).
 */
import { describe, expect, it } from "vitest";
import { threadBoundTo } from "../../src/app/bound-thread.js";
import { movedPausesOf } from "../../src/app/erase-actor-run.js";
import { NOT_JSON, isRecord, parsedJson } from "../../src/app/erase-json.js";
import type { ExecutionIdentity } from "../../src/infrastructure/execution-lease.repository.js";

describe("#1471: the JSON a job keeps", () => {
  it("reads what a text holds, and NOT_JSON when it is no JSON", () => {
    expect(parsedJson('{"a":1}')).toStrictEqual({ a: 1 });
    expect(parsedJson("[1,2]")).toStrictEqual([1, 2]);
    expect(parsedJson("null")).toBeNull();
    expect(parsedJson("")).toBe(NOT_JSON);
    expect(parsedJson("{not json")).toBe(NOT_JSON);
  });

  it("tells an object from every other value", () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord({ a: 1 })).toBe(true);
    expect(isRecord([])).toBe(true);
    expect(isRecord(null)).toBe(false);
    expect(isRecord(undefined)).toBe(false);
    expect(isRecord("text")).toBe(false);
    expect(isRecord(7)).toBe(false);
    expect(isRecord(() => undefined)).toBe(false);
  });
});

describe("#1471: a thread minted for a start", () => {
  const claims: ExecutionIdentity[] = [];
  const bound = threadBoundTo(
    (access) => Promise.resolve(access.threadId ?? "minted-thread"),
    () => ({
      reservedIds: {
        claim: (identity) => {
          claims.push(identity);
          return Promise.resolve(true);
        },
        keep: (identity) => Promise.resolve(identity.executionId),
      },
    }),
  );

  it("is claimed on the tree again with its owner and thread, once it exists", async () => {
    claims.length = 0;
    expect(await bound({ tenantId: "acme", ownerId: "u-1", threadId: undefined }, "e-1")).toBe(
      "minted-thread",
    );
    expect(claims).toStrictEqual([
      { executionId: "e-1", tenantId: "acme", ownerId: "u-1", threadId: "minted-thread" },
    ]);
  });

  it("is not claimed again when the caller named it: the first claim had it", async () => {
    claims.length = 0;
    expect(await bound({ tenantId: "acme", ownerId: undefined, threadId: "named" }, "e-2")).toBe(
      "named",
    );
    expect(claims).toStrictEqual([]);
  });
});

describe("#1471: the pauses an actor job moved before it was opened", () => {
  it("are the count its options kept, and none when they kept none or no number", () => {
    expect(movedPausesOf('{"anonymiseOrgId":false,"reassignedPauses":3}')).toBe(3);
    expect(movedPausesOf('{"anonymiseOrgId":false}')).toBe(0);
    expect(movedPausesOf('{"reassignedPauses":"3"}')).toBe(0);
    expect(movedPausesOf("not json")).toBe(0);
    expect(movedPausesOf("null")).toBe(0);
  });
});
