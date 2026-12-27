/** #1664 (r4): the look that finds the pauses nobody answered for longer than the policy's threshold, and tells of each once. */
import { describe, expect, it, vi } from "vitest";
import {
  STALLED_LOOK_EVERY,
  STALLED_PAGE,
  StalledLook,
  stalledLookOf,
  type StalledSources,
} from "../../src/application/pause-stalled-look.js";
import type { Infrastructure } from "../../src/infrastructure/contracts.js";
import type { PauseReflection } from "../../src/application/pause-reflection.js";
import type { PauseRecord } from "../../src/infrastructure/pause-record.js";
import { hours, minutes } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";

const NOW = Date.parse("2026-01-10T00:00:00.000Z");
const DAY = hours(24);

const waiting = (pauseId: string, more: object = {}): PauseRecord =>
  asFixture<PauseRecord>({
    tenantId: "acme",
    rootExecutionId: "root-1",
    pauseId,
    askedAt: new Date(NOW - DAY),
    ...more,
  });

function world(open: readonly PauseRecord[], more: Partial<StalledSources> = {}) {
  let now = NOW;
  const stalled = vi.fn<StalledSources["stalled"]>();
  const page = vi.fn((_filter: unknown, limit: number, after?: string) => {
    const from = Number(after ?? "0");
    const pauses = open.slice(from, from + limit);
    return Promise.resolve(
      from + limit < open.length ? { pauses, next: String(from + limit) } : { pauses },
    );
  });
  const records = vi.fn((_tenant: string, runId: string) =>
    Promise.resolve(
      runId === "none"
        ? undefined
        : { workflow: runId.startsWith("foreign") ? "other-workflow" : "desk-workflow" },
    ),
  );
  const look = new StalledLook(
    asFixture<StalledSources>({
      pauses: { findPageOfAllTenants: page },
      records: { findByTenantIdAndRunId: records },
      bundles: new Set(["desk-workflow"]),
      clock: { now: () => new Date(now) },
      stalledAfterMs: DAY,
      stalled,
      ...more,
    }),
  );
  const told = () => stalled.mock.calls.map(([pause, at]) => [pause.pauseId, at.toISOString()]);
  const passed = async (ms: number) => {
    now += ms;
    await look.run();
  };
  return { look, page, records, stalled, told, passed };
}

describe("the look for stalled pauses (#1664)", () => {
  it("tells of a pause open for the threshold, at the time it passed it, and of none that is younger", async () => {
    const { look, told, page } = world([
      waiting("long", { askedAt: new Date(NOW - DAY - 5) }),
      waiting("just"),
      waiting("young", { askedAt: new Date(NOW - DAY + 1) }),
    ]);

    await look.run();

    expect(told()).toEqual([
      ["long", new Date(NOW - 5).toISOString()],
      ["just", new Date(NOW).toISOString()],
    ]);
    expect(page).toHaveBeenCalledWith({ statuses: ["pending"] }, STALLED_PAGE, undefined);
  });

  it("leaves a pause with a reminder to come to the reminder", async () => {
    const { look, told } = world([waiting("reminded-later", { remindAt: new Date(NOW + 1) })]);

    await look.run();

    expect(told()).toEqual([]);
  });

  it("tells of a pause once in this instance, and looks once a minute", async () => {
    const { look, told, page, passed } = world([waiting("p")]);

    await look.run();
    await passed(STALLED_LOOK_EVERY - 1);
    expect(page).toHaveBeenCalledTimes(1);
    await passed(1);

    expect(page).toHaveBeenCalledTimes(2);
    expect(told()).toHaveLength(1);
    expect(STALLED_LOOK_EVERY).toBe(minutes(1));
  });

  it("reads one page per look, goes on where it stopped, and starts again after the last", async () => {
    const many = Array.from({ length: STALLED_PAGE + 1 }, (_, at) => waiting(`p-${String(at)}`));
    const { look, told, page, passed } = world(many);

    await look.run();
    expect(told()).toHaveLength(STALLED_PAGE);
    await passed(STALLED_LOOK_EVERY);
    expect(told()).toHaveLength(STALLED_PAGE + 1);
    await passed(STALLED_LOOK_EVERY);

    expect(told()).toHaveLength(STALLED_PAGE + 1);
    expect(page.mock.calls.map(([, , after]) => after)).toEqual([
      undefined,
      String(STALLED_PAGE),
      undefined,
    ]);
  });

  it("forgets a pause that is gone, so what it remembers stays as small as what is open", async () => {
    const open = [waiting("p")];
    const { look, told, passed } = world(open);
    await look.run();

    open.length = 0;
    await passed(STALLED_LOOK_EVERY);
    // an id is never used again; the same one tells here that it was forgotten
    open.push(waiting("p"));
    await passed(STALLED_LOOK_EVERY);

    expect(told()).toHaveLength(2);
  });

  it("leaves another application's pause, and one whose run has no record, and reads each root once", async () => {
    const { look, told, records, passed } = world([
      waiting("foreign", { rootExecutionId: "foreign-1" }),
      waiting("orphan", { rootExecutionId: "none" }),
      waiting("own"),
    ]);

    await look.run();
    await passed(STALLED_LOOK_EVERY);

    expect(told().map(([id]) => id)).toEqual(["own"]);
    expect(records).toHaveBeenCalledTimes(3);
  });

  it("passes a held tree's pause, which nobody can answer, and tells of it once it was lifted", async () => {
    let hold: object | undefined = { reason: "incident" };
    const leases = asFixture<NonNullable<StalledSources["leases"]>>({
      pauseOf: () => Promise.resolve({ hold }),
    });
    const { look, told, passed } = world([waiting("held")], { leases });

    await look.run();
    expect(told()).toEqual([]);
    hold = undefined;
    await passed(STALLED_LOOK_EVERY);

    expect(told()).toHaveLength(1);
  });

  it("a store that fails fails this look alone: the next one reads the same page", async () => {
    const { look, told, page, passed } = world([waiting("p")]);
    page.mockRejectedValueOnce(new Error("down"));

    await expect(look.run()).rejects.toThrow("down");
    await passed(STALLED_LOOK_EVERY);

    expect(told()).toHaveLength(1);
  });

  it("tracks pauses with the same pauseId in different tenants separately", async () => {
    const open = [waiting("same-id", { tenantId: "tenant-a" })];
    const { look, told, passed } = world(open);

    await look.run();
    open.push(waiting("same-id", { tenantId: "tenant-b" }));
    await passed(STALLED_LOOK_EVERY);

    expect(told()).toHaveLength(2);
  });

  it("passes the pause key to leases.pauseOf and handles undefined pauseOf result or missing leases", async () => {
    const pauseOf = vi.fn().mockResolvedValue(undefined);
    const leases = asFixture<NonNullable<StalledSources["leases"]>>({ pauseOf });
    const withLeases = world([waiting("p-1", { tenantId: "t-9", rootExecutionId: "r-9" })], {
      leases,
    });
    await withLeases.look.run();
    expect(pauseOf).toHaveBeenCalledExactlyOnceWith({ tenantId: "t-9", rootExecutionId: "r-9" });
    expect(withLeases.told()).toHaveLength(1);

    const withoutLeases = world([waiting("p-2")], { leases: undefined });
    await withoutLeases.look.run();
    expect(withoutLeases.told()).toHaveLength(1);
  });

  it("stalledLookOf names the look stalled-pauses and runs it", async () => {
    const findPageOfAllTenants = vi.fn().mockResolvedValue({ pauses: [waiting("p-look")] });
    const findByTenantIdAndRunId = vi.fn().mockResolvedValue({ workflow: "desk-workflow" });
    const stalled = vi.fn();
    const timer = stalledLookOf(
      asFixture<Pick<Infrastructure, "pausedExecutions" | "records" | "clock" | "executionLeases">>(
        {
          pausedExecutions: { findPageOfAllTenants },
          records: { findByTenantIdAndRunId },
          executionLeases: undefined,
          clock: { now: () => new Date(NOW) },
        },
      ),
      asFixture<PauseReflection>({ stalledAfterMs: DAY, stalled }),
      new Set(["desk-workflow"]),
    );

    expect(timer.name).toBe("stalled-pauses");
    await timer.run();
    expect(stalled).toHaveBeenCalledTimes(1);
  });
});
