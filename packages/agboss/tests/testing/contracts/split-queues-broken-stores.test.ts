/**
 * #786, #1616: every one of the 14 cases in `splitQueuesContract` is caught by a deliberately broken store.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { namesOf, runContractFixtures, type FixtureRun } from "./fixture-runs.js";

const FILTER = "split-queues-broken-filter.contract-fixture.ts";
const DEMAND_PAGE = "split-queues-broken-demand-page.contract-fixture.ts";
const CAP = "split-queues-broken-cap.contract-fixture.ts";
const BACKEND = "split-queues-broken-backend.contract-fixture.ts";
const TENANTS_MAX = "split-queues-broken-tenants-max.contract-fixture.ts";
const TENANTS_UNION = "split-queues-broken-tenants-union.contract-fixture.ts";

let run: FixtureRun;

beforeAll(async () => {
  run = await runContractFixtures([FILTER, DEMAND_PAGE, CAP, BACKEND, TENANTS_MAX, TENANTS_UNION]);
}, 120_000);

describe("#786, #1616: broken stores are caught by all 14 splitQueuesContract cases", () => {
  it("the run fails and covers all 6 fixtures", () => {
    expect(run.isFailed).toBe(true);
    expect(new Set(run.cases.map((found) => found.file))).toEqual(
      new Set([FILTER, DEMAND_PAGE, CAP, BACKEND, TENANTS_MAX, TENANTS_UNION]),
    );
  });

  it("filterChildDemandRoots ignoring fences/status fails cases 1 and 2", () => {
    const failed = namesOf(run, FILTER, "fail");
    expect(failed.some((n) => n.startsWith("case 1:"))).toBe(true);
    expect(failed.some((n) => n.startsWith("case 2:"))).toBe(true);
  });

  it("listDemandByRoot ignoring buildId and nextCursor fails cases 3, 4, and 5", () => {
    const failed = namesOf(run, DEMAND_PAGE, "fail");
    expect(failed.some((n) => n.startsWith("case 3:"))).toBe(true);
    expect(failed.some((n) => n.startsWith("case 4:"))).toBe(true);
    expect(failed.some((n) => n.startsWith("case 5:"))).toBe(true);
  });

  it("broken active counts / externalActiveByTenant fails cases 7, 8, 9, and 11", () => {
    const failed = namesOf(run, CAP, "fail");
    expect(failed.some((n) => n.startsWith("case 7:"))).toBe(true);
    expect(failed.some((n) => n.startsWith("case 8:"))).toBe(true);
    expect(failed.some((n) => n.startsWith("case 9:"))).toBe(true);
    expect(failed.some((n) => n.startsWith("case 11:"))).toBe(true);
  });

  it("misdeclared same backend fails cases 6 and 10", () => {
    const failed = namesOf(run, BACKEND, "fail");
    expect(failed.some((n) => n.startsWith("case 6:"))).toBe(true);
    expect(failed.some((n) => n.startsWith("case 10:"))).toBe(true);
  });

  it("missing listActiveTenants fails case 12", () => {
    const failed = namesOf(run, TENANTS_MAX, "fail");
    expect(failed.some((n) => n.startsWith("case 12:"))).toBe(true);
  });

  it("broken listActiveTenants ids/cursor fails cases 13 and 14", () => {
    const failed = namesOf(run, TENANTS_UNION, "fail");
    expect(failed.some((n) => n.startsWith("case 13:"))).toBe(true);
    expect(failed.some((n) => n.startsWith("case 14:"))).toBe(true);
  });

  it("all 14 cases are caught across the broken store fixtures", () => {
    const caught = new Set(
      run.cases
        .filter((found) => found.state === "fail")
        .map((found) => /^case (\d+):/.exec(found.name)?.[1])
        .filter((n): n is string => n !== undefined),
    );
    expect(caught).toEqual(
      new Set(["1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14"]),
    );
  });
});
