/**
 * #1878: in a rolling deployment the instance that finds a root of the queue without its worker may be one of a build that may not continue
 * it. It gives the lease back, and the next holder no longer sees that somebody died: the death is written down before, and counted by the
 * first instance that may go on.
 */
import { beforeEach, describe, expect, vi } from "vitest";
import type * as ResumeGate from "../../src/app/resume-gate.js";
import { ExecutionError, HoldReason } from "../../src/index.js";
import { testWith } from "../../src/testing/index.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { seconds } from "../../src/units/index.js";
import { passLive } from "../helpers/live-time.js";
import { resetLogged } from "../helpers/log.js";
import { until } from "../helpers/until.js";
import { kill, resetRecovery, seen } from "../infrastructure/fixtures/recovery.workflow.js";
import {
  cureAll,
  deadly,
  DefaultLimitApplication,
  resetDeadly,
  StepsWorkflowStart,
} from "./fixtures/takeover-limit.workflow.js";

/** The instances of the build that may not continue the root, and how often they were refused under its lease. */
const older = vi.hoisted(() => ({ instances: new Set<string>(), refusals: [] as string[] }));

vi.mock("../../src/app/resume-gate.js", async (original) => {
  const gate = await original<typeof ResumeGate>();
  const decideResume: typeof gate.decideResume = (own, request, options) => {
    const instance = own?.sources.instanceId ?? "";
    // where the root rests is known under its lease only
    if (options?.isPointKnown === false || !older.instances.has(instance))
      return gate.decideResume(own, request, options);
    older.refusals.push(instance);
    return Promise.reject(
      new ExecutionError.IncompatibleResume({
        message: "an older build",
        ...request,
        problems: [],
      } as never),
    );
  };
  return { ...gate, decideResume };
});

const seven = testWith(DefaultLimitApplication, { storage: "listed", instances: 7 });

beforeEach(() => {
  resetRecovery();
  resetDeadly();
  resetLogged();
  older.instances.clear();
  older.refusals.length = 0;
});

/** The worker whose step runs dies, its lease runs out, and a sweep looks. */
async function crash(clock: VirtualClock, holder: string | undefined): Promise<void> {
  if (holder === undefined) throw new Error("no instance holds a lease");
  kill(holder);
  await passLive(clock, seconds(62));
}

describe("#1878: a root of the queue whose dead workers an older build finds first", () => {
  seven("is held at the third death all the same", async ({ apps, clock }) => {
    deadly.steps.add("first");
    for (const app of apps) await app.ready();
    const [first] = apps;
    if (first === undefined) throw new Error("the test runs no instance");
    const { executionId } = await first.enqueue(StepsWorkflowStart, { text: "go" } as never);
    await until(() => deadly.starts.length > 0, "the first start");
    // whoever runs it is of the new build, with three more; the sweeps of the other three come first
    const holder = seen.leases.at(-1)?.holderInstanceId ?? "";
    const others = apps.map((_, at) => `instance-${String(at + 1)}`).filter((id) => id !== holder);
    for (const id of others.slice(0, 3)) older.instances.add(id);
    for (const deaths of [1, 2, 3]) {
      await until(() => deadly.starts.length >= deaths, `${String(deaths)} starts`);
      await crash(clock, seen.leases.at(-1)?.holderInstanceId);
    }
    const alive = apps.at(-1);
    await until(async () => ((await alive?.listHeld())?.items.length ?? 0) > 0, "a held tree");
    await passLive(clock, seconds(120));

    expect(older.refusals.length).toBeGreaterThan(0);
    expect((await alive?.listHeld())?.items).toMatchObject([
      { executionId, reason: HoldReason.TakeoverLimit },
    ]);
    expect(deadly.starts).toEqual(["first", "first", "first"]);
    cureAll();
  });
});
