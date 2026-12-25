import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import type { Clock } from "../../src/infrastructure/clock.js";
import type { TestApp } from "../../src/testing/index.js";

interface BusyWorker {
  readonly beats: () => Promise<number>;
  readonly dies: () => Promise<void>;
}

/** Another worker of `app`'s build that is busy all the time: it beats and claims nothing. */
export async function busyWorkerOf(app: TestApp, clock: Pick<Clock, "now">): Promise<BusyWorker> {
  const { builds } = app.resolve(ExecutionRecordRepository);
  const application = "variant-application";
  const [own] = await builds.liveBuilds(application, 0);
  if (own === undefined) throw new Error("the instance is a worker of a build");
  const { buildId, snapshotHash } = own;
  const beats = () =>
    builds.heartbeatBuild({
      ...{ application, buildId, snapshotHash, instanceId: "busy-worker" },
      at: clock.now().getTime(),
    });
  return { beats, dies: () => builds.retireInstance(application, "busy-worker") };
}
