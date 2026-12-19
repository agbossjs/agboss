/** #1614 AC1: the build store counts as alive only the instances that are workers: an `Api` one beats and is not one. */
import { describe, expect, it } from "vitest";
import { TurnStoreRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { createSqliteTurnStore } from "../../src/turns/index.js";

const APP = "desk-application";

describe("#1614 AC1: liveBuilds counts workers", () => {
  it("AC1: a beat that is no worker's is not counted, one that says nothing or says worker is", async () => {
    const clock = new VirtualClock();
    const { builds } = new TurnStoreRecordRepository(
      createSqliteTurnStore(":memory:", () => clock.now()),
    );
    await builds.registerBuild({
      application: APP,
      buildId: "build-1",
      snapshotHash: "snap-a",
      snapshotFormatVersion: 2,
      payload: "{}",
      workflowConfigs: {},
    });
    const beat = (instanceId: string, isWorker?: boolean) =>
      builds.heartbeatBuild({
        application: APP,
        instanceId,
        buildId: "build-1",
        snapshotHash: "snap-a",
        at: clock.now().getTime(),
        ...(isWorker === undefined ? {} : { isWorker }),
      });
    const alive = async () =>
      (await builds.liveBuilds(APP, clock.now().getTime())).map((one) => one.instances);

    await beat("api-pod", false);
    expect(await alive()).toEqual([]);
    await beat("quiet-pod");
    await beat("worker-pod", true);

    expect(await alive()).toEqual([2]);
  });
});
