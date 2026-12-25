/**
 * #1665 (Q10): a canary worker — `createApp(App, { canary: true })` or `AGBOSS_CANARY=true` — claims only the queued roots pinned
 * to its own build and continues only the trees its build runs; it stays the primary workers' to run everything else.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import type { BuiltApp } from "../../src/app/create-app.js";
import { productionOptionsOf } from "../../src/application/app-options.js";
import { CANARY_VARIABLE, isCanaryOf, ownTreesOnly } from "../../src/application/canary.js";
import { ErasureKind, isErasable } from "../../src/infrastructure/execution-erasure.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { replyWith, testWith } from "../../src/testing/index.js";
import {
  JobSearchApplication,
  resetSeen,
  Searcher,
  SearchStart,
  seen,
  ShortlistDto,
} from "../app/fixtures/run-input.workflow.js";

beforeEach(resetSeen);

describe("which instance is a canary", () => {
  it("is what the option says, else the variable, else no", () => {
    expect(isCanaryOf({ processEnv: {} })).toBe(false);
    expect(isCanaryOf({ processEnv: { [CANARY_VARIABLE]: "true" } })).toBe(true);
    expect(isCanaryOf({ processEnv: { [CANARY_VARIABLE]: "false" } })).toBe(false);
    expect(isCanaryOf({ processEnv: { [CANARY_VARIABLE]: "" } })).toBe(false);
    expect(isCanaryOf({ canary: false, processEnv: { [CANARY_VARIABLE]: "true" } })).toBe(false);
    expect(isCanaryOf({ canary: true, processEnv: {} })).toBe(true);
  });

  it("refuses a variable that is neither true nor false: a mistyped canary must not take the primary traffic", () => {
    expect(() => isCanaryOf({ processEnv: { [CANARY_VARIABLE]: "1" } })).toThrow(
      'AGBOSS_CANARY is "true" or "false" — not "1"',
    );
  });

  it("is an option of createApp, a boolean", () => {
    expect(productionOptionsOf({ canary: true })).toMatchObject({ canary: true });
    expect(productionOptionsOf({})).not.toHaveProperty("canary");
    expect(() => productionOptionsOf({ canary: "yes" })).toThrow(
      'createApp\'s canary is true or false — not "yes"',
    );
  });
});

describe("the trees a canary continues", () => {
  const record = { tenantId: "acme", runId: "run-1" };
  const pause = { tenantId: "acme", rootExecutionId: "run-1" };
  const signal = new AbortController().signal;

  const rig = (latest: string | undefined, targetBuildId?: string) => {
    const calls = {
      recover: vi.fn(() => Promise.resolve()),
      expire: vi.fn(() => Promise.resolve()),
      resend: vi.fn(() => Promise.resolve()),
      poll: vi.fn(() => Promise.resolve()),
      closeOrphan: vi.fn(() => Promise.resolve(true)),
      wakeAnswered: vi.fn(() => Promise.resolve(true)),
      wakeParked: vi.fn(() => Promise.resolve(true)),
    };
    const executionBuild = vi.fn((_tenantId: string, _root: string) =>
      Promise.resolve(latest === undefined ? undefined : { latest: { buildId: latest } }),
    );
    const stamp = vi.fn(() => Promise.resolve({ isStamped: true }));
    const ownBuild = { ref: { buildId: "canary-build" }, records: { executionBuild }, stamp };
    const infrastructure = {
      executionTrees: { findByIdInTree: () => Promise.resolve(undefined) },
      rootQueue: { findByTenantIdAndExecutionId: () => Promise.resolve({ targetBuildId }) },
    };
    const [kept] = ownTreesOnly([calls as never], { ownBuild, infrastructure } as never);
    if (kept === undefined) throw new Error("one workflow");
    return { calls, kept, executionBuild, stamp };
  };

  const runAll = async (kept: BuiltApp) => {
    await kept.recover(record as never, signal);
    await kept.expire(record as never, signal);
    await kept.resend(pause as never, signal);
    await kept.poll(pause as never, signal, () => undefined);
    return [
      await kept.closeOrphan(record as never),
      await kept.wakeAnswered(record as never),
      await kept.wakeParked(record as never),
    ];
  };

  it("are the ones its build took last", async () => {
    const { calls, kept, executionBuild } = rig("canary-build");

    expect(await runAll(kept)).toEqual([true, true, true]);
    for (const call of Object.values(calls)) expect(call).toHaveBeenCalledOnce();
    expect(new Set(executionBuild.mock.calls.map((call) => call.join("/")))).toEqual(
      new Set(["acme/run-1"]),
    );
  });

  it("and the ones pinned to its build that no build took yet: their worker died as they began", async () => {
    const { calls, kept, stamp } = rig(undefined, "canary-build");

    expect(await runAll(kept)).toEqual([true, true, true]);
    for (const call of Object.values(calls)) expect(call).toHaveBeenCalledOnce();
    expect(stamp).toHaveBeenCalledWith("acme", "run-1");
  });

  it.each([
    ["another build", "primary-build", undefined],
    ["no build", undefined, undefined],
    ["no build, pinned to another,", undefined, "other-build"],
  ] as const)("never one %s took last", async (_name, latest, pin) => {
    const { calls, kept, stamp } = rig(latest, pin);

    expect(await runAll(kept)).toEqual([false, false, false]);
    expect(stamp).not.toHaveBeenCalled();
    for (const call of Object.values(calls)) expect(call).not.toHaveBeenCalled();
  });

  it("are none for an instance with no build of its own", async () => {
    const recover = vi.fn(() => Promise.resolve());
    const [kept] = ownTreesOnly([{ recover } as never], {} as never);
    await kept?.recover(record as never, signal);

    expect(recover).not.toHaveBeenCalled();
  });
});

const test = testWith(JobSearchApplication, {
  instances: [{ role: ExecutionRole.Ingress }, { role: ExecutionRole.Worker, canary: true }],
});

describe("what a canary worker claims", () => {
  test("only a root pinned to its build: an unpinned one of the same build waits for a primary worker", async ({
    apps,
    mockModel,
  }) => {
    mockModel(Searcher).thenReturn(replyWith(ShortlistDto, { text: "pinned" }));
    const [ingress, canary] = apps;
    if (ingress === undefined || canary === undefined) throw new Error("two instances");
    await ingress.ready();
    const queue = ingress.resolve(RootExecutionQueueRepository);
    const input = { text: "find", limit: 3 };
    const plain = await ingress.enqueue(SearchStart, input as never);
    const row = await queue.findByTenantIdAndExecutionId("default", plain.executionId);
    if (row === undefined) throw new Error("a queued row");
    // the front's row as an experiment pins it to the build both instances run
    const pinned = await ingress.enqueue(SearchStart, input as never);
    const twin = await queue.findByTenantIdAndExecutionId("default", pinned.executionId);
    if (twin === undefined) throw new Error("a queued row");
    if (!isErasable(queue)) throw new Error("an erasable queue");
    await queue.eraseData({
      scope: { kind: ErasureKind.Thread, tenantId: "default", threadId: twin.threadId },
      keys: () => Promise.resolve({ roots: [], threads: [] }),
    });
    await queue.enqueue({ ...twin, targetBuildId: row.buildId });

    await canary.ready();

    await expect
      .poll(
        async () =>
          (await queue.findByTenantIdAndExecutionId("default", pinned.executionId))?.status,
        {
          timeout: 8000,
        },
      )
      .toBe("answered");
    expect(seen.actions).toHaveLength(1);
    expect(await queue.findByTenantIdAndExecutionId("default", plain.executionId)).toMatchObject({
      status: "queued",
    });
  });
});
