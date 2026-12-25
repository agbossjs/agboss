/**
 * #1614 AC1: the liveness row of an instance by its role — an `Ingress` instance has none, an `Api` one beats but is no worker
 * (`liveBuilds` never counts it as one that sweeps), any other is a worker, and an instance that names no role is as before.
 */
import { describe, expect, it, vi } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { OwnBuild } from "../../src/app/own-build.js";
import { VirtualClock } from "../../src/testing/clock.js";
import type { BuildStore } from "../../src/turns/index.js";

function build(role: ExecutionRole | undefined, isCanary?: boolean) {
  const clock = new VirtualClock();
  const heartbeatBuild = vi.fn((_beat: unknown) => Promise.resolve(1));
  const records = {
    registerBuild: () =>
      Promise.resolve({
        buildId: "mine",
        snapshotHash: "h-mine",
        buildSequence: 1,
        isNew: true,
        drift: [],
      }),
    ensureSnapshot: () => Promise.resolve(),
    heartbeatBuild,
  } as never;
  const own = new OwnBuild({
    application: "shop",
    instanceId: "pod-1",
    buildId: "mine",
    snapshot: { snapshotFormatVersion: 1, application: "shop", workflows: {} } as never,
    snapshotHash: "h-mine",
    records,
    clock,
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
    registers: true,
    ...(role === undefined ? {} : { role }),
    isCanary,
  });
  return { own, heartbeatBuild };
}

describe("#1614 AC1: the liveness row by role", () => {
  it.each([
    [undefined, true],
    [ExecutionRole.All, true],
    [ExecutionRole.Worker, true],
    [ExecutionRole.Api, false],
  ])("AC1: role %s beats, as a worker: %s", async (role, isWorker) => {
    const { own, heartbeatBuild } = build(role);

    await own.register({});

    expect(heartbeatBuild).toHaveBeenCalledTimes(1);
    expect(heartbeatBuild.mock.calls[0]?.[0]).toMatchObject({
      application: "shop",
      instanceId: "pod-1",
      buildId: "mine",
      isWorker,
    });
  });

  it.each([
    [undefined, false],
    [false, false],
    [true, true],
  ])("#1665: a canary's beat says so: %s is %s", async (given, isCanary) => {
    const { own, heartbeatBuild } = build(undefined, given);

    await own.register({});

    expect(heartbeatBuild.mock.calls[0]?.[0]).toMatchObject({ isWorker: true, isCanary });
  });

  it("#1665: a beat names the profiles the instance cannot run, and one that changes them is not waited for", async () => {
    const { own, heartbeatBuild } = build(ExecutionRole.Worker);
    const said = () =>
      heartbeatBuild.mock.calls.map(
        ([beat]): unknown => Reflect.get(beat as object, "unavailableProfiles") as unknown,
      );
    let gone: readonly string[] = [];
    own.unavailableProfiles = () => gone;
    await own.register({});

    gone = ["terse", "economy", "terse"];
    await own.beat();
    await own.beat();
    expect(said()).toEqual([[], ["economy", "terse"]]);

    gone = [];
    await own.beat();
    expect(said()).toEqual([[], ["economy", "terse"], []]);
  });

  it("AC1: an Ingress instance registers its build and never beats, not even when forced", async () => {
    const { own, heartbeatBuild } = build(ExecutionRole.Ingress);

    await own.register({});
    await own.beat(true);

    expect(heartbeatBuild).not.toHaveBeenCalled();
    expect(own.ref).toBeDefined();
  });
});
