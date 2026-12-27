/**
 * #1400: how often the recovery sweep asks again for an erasure it could not finish. A record that cannot be read waits
 * for an operator, not for the next look: the pause grows. A store that is down comes back by itself: it does not. And
 * a request asked again by hand never waits.
 */
import { describe, expect, it } from "vitest";
import { eraseDataIn, type SweepState } from "../../src/app/erase-data.js";
import { EraseStatus } from "../../src/app/erase-types.js";
import { DurableExecutionStatus, ExecutionCancelOutcome } from "../../src/app/execution-control.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { ErasureKind, type StoreErasure } from "../../src/infrastructure/execution-erasure.js";
import { hours, minutes, type Milliseconds } from "../../src/units/index.js";
import { leaveErasureOf } from "../../src/application/left-work.js";
import { wakeRefuserOf } from "../../src/application/wake-refuser.js";
import type { FrameworkLog } from "../../src/infrastructure/logger.js";
import { asFixture } from "../helpers/as-fixture.js";
import { BACKENDS, swept, type ActorBackend } from "./erase-actor.fixture.js";

const UNREADABLE = new StoreError.UnreadableRecord({
  record: "a2a file",
  ids: "key files/a",
  fields: "(the text)",
});

/** A store that fails with `failure` until it is healed, and counts how often it is asked. */
class Failing {
  calls = 0;
  failure: Error | undefined;
  constructor(
    failure: Error,
    private readonly during: () => Promise<void> = () => Promise.resolve(),
  ) {
    this.failure = failure;
  }
  async eraseData(): Promise<StoreErasure> {
    this.calls += 1;
    await this.during();
    if (this.failure !== undefined) throw this.failure;
    return { erased: { rows: 1 }, tombstoned: {}, cleared: {}, notSelected: [] };
  }
}

/** What one instance remembers between its looks. */
const memory = (): Pick<SweepState, "failed"> => ({ failed: new Map() });

/** The minutes at which the store was asked, one look a minute for `length`. */
async function askedAt(
  backend: ActorBackend,
  store: Failing,
  length: Milliseconds,
  state: Partial<SweepState> = {},
): Promise<number[]> {
  const surface = backend.surface({ stores: { store } });
  const kept = { ...memory(), ...state };
  const asked: number[] = [];
  for (let minute = 0; minute <= length / minutes(1); minute += 1) {
    const before = store.calls;
    await swept(surface, kept);
    if (store.calls > before) asked.push(minute);
    await backend.clock.advance(minutes(1));
  }
  return asked;
}

const opened = (backend: ActorBackend, jobId = "job-a", tenantId = "default") =>
  backend.leases.openErasure({
    jobId,
    selector: { kind: ErasureKind.Tenant, tenantId },
    options: "{}",
  });

describe.each(BACKENDS.map((make) => [make().name, make] as const))(
  "#1400: an erasure asked again by the recovery sweep (%s)",
  (_name, make) => {
    it("waits twice as long after each unreadable record, up to six hours: some ten looks a day, not 288", async () => {
      const backend = make();
      await opened(backend);

      const asked = await askedAt(backend, new Failing(UNREADABLE), hours(24));

      expect(asked).toEqual([0, 5, 15, 35, 75, 155, 315, 635, 995, 1355]);
    });

    it.each([
      ["six hours", {}],
      ["the application's twelve minutes", { maxRetryPause: minutes(12) }],
    ])(
      "#786: it is demand for a worker exactly when this one takes it, and none while it is left alone: up to %s",
      async (_longest, state) => {
        const backend = make();
        await opened(backend);
        const store = new Failing(UNREADABLE);
        const log = asFixture<FrameworkLog>({ warn: () => undefined });
        const onLeft = leaveErasureOf(wakeRefuserOf(backend.leases, undefined, log));
        const surface = backend.surface({ stores: { store } });
        const kept = { ...memory(), ...state, onLeft };
        const wrong: string[] = [];
        for (let minute = 0; minute <= hours(24) / minutes(1); minute += 1) {
          const demand = await backend.leases.countUnfinishedErasures?.();
          const before = store.calls;
          await swept(surface, kept);
          const taken = store.calls - before;
          if (demand !== taken)
            wrong.push(
              `minute ${String(minute)}: demand ${String(demand)}, taken ${String(taken)}`,
            );
          await backend.clock.advance(minutes(1));
        }

        expect(wrong).toEqual([]);
        expect(store.calls).toBeGreaterThan(9);
      },
    );

    it("waits as long as the application says at most", async () => {
      const backend = make();
      await opened(backend);

      const asked = await askedAt(backend, new Failing(UNREADABLE), hours(1), {
        maxRetryPause: minutes(12),
      });

      expect(asked).toEqual([0, 5, 15, 27, 39, 51]);
    });

    it("waits five minutes after any other failure, each time", async () => {
      const backend = make();
      await opened(backend);

      const asked = await askedAt(backend, new Failing(new Error("store down")), minutes(30));

      expect(asked).toEqual([0, 5, 10, 15, 20, 25, 30]);
    });

    it("starts over once the failure is another one", async () => {
      const backend = make();
      await opened(backend);
      const store = new Failing(UNREADABLE);
      const state = memory();
      expect(await askedAt(backend, store, minutes(15), state)).toEqual([0, 5, 15]);

      // the next look is due 20 minutes after the last one, a minute of which went by
      store.failure = new Error("store down");
      expect(await askedAt(backend, store, minutes(30), state)).toEqual([19, 24, 29]);
    });

    it("counts the pause from the failure, not from the look's start", async () => {
      const backend = make();
      await opened(backend);
      const store = new Failing(new Error("store down"), () => backend.clock.advance(minutes(10)));
      const surface = backend.surface({ stores: { store } });
      const state = memory();

      await swept(surface, state);
      await swept(surface, state);

      expect(store.calls).toBe(1);
    });

    it("runs at once when it is asked for by hand, however long the sweep would wait, and is forgotten then", async () => {
      const backend = make();
      const store = new Failing(UNREADABLE);
      const surface = backend.surface({ stores: { store } });
      const state = memory();
      await opened(backend);
      for (let look = 0; look < 40; look += 1) {
        await swept(surface, state);
        await backend.clock.advance(minutes(5));
      }
      expect(state.failed.size).toBe(1);
      const before = store.calls;
      await swept(surface, state);
      expect(store.calls).toBe(before);

      // the operator removed the object
      store.failure = undefined;
      expect((await eraseDataIn(surface, {})).status).toBe(EraseStatus.Completed);

      await swept(surface, state);
      expect(state.failed.size).toBe(0);
    });

    it("keeps the pauses of all the jobs it is leaving, page after page", async () => {
      const backend = make();
      const store = new Failing(UNREADABLE);
      const surface = backend.surface({ stores: { store } });
      const state = memory();
      for (let n = 0; n < 45; n += 1) await opened(backend, `job-${String(n)}`, `t-${String(n)}`);

      await swept(surface, state);
      await swept(surface, state);

      expect(state.failed.size).toBe(45);
      expect(store.calls).toBe(45);
    });

    it("does not forget a job on a later page while earlier pages are full", async () => {
      const backend = make();
      const store = new Failing(UNREADABLE);
      const surface = backend.surface({ stores: { store } });
      const state = memory();
      for (let n = 0; n < 21; n += 1) await opened(backend, `job-${String(n)}`, `t-${String(n)}`);

      await swept(surface, state);
      await backend.clock.advance(minutes(5));
      await swept(surface, state);

      expect(state.failed.get("job-20")?.pause).toBe(minutes(10));
    });

    it("begins no further job once the instance stops", async () => {
      const backend = make();
      const store = new Failing(new Error("store down"));
      for (const n of ["1", "2", "3"]) await opened(backend, `job-${n}`, `t-${n}`);

      await swept(backend.surface({ stores: { store } }), {
        isStopped: () => store.calls === 2,
      });

      expect(store.calls).toBe(2);
    });

    it("leaves a blocked job unfinished without throwing when onLeft is omitted", async () => {
      const backend = make();
      await backend.leases.claimExecutionId({
        executionId: "root-live",
        tenantId: "default",
        ownerId: "ann",
        threadId: "t-live",
      });
      await backend.leases.openErasure({
        jobId: "job-blocked",
        selector: { kind: ErasureKind.Owner, tenantId: "default", ownerId: "ann" },
        options: "{}",
      });
      const surface = backend.surface({
        control: {
          cancelExecution: () => Promise.resolve(ExecutionCancelOutcome.Requested),
          executionStateOf: () => Promise.resolve({ status: DurableExecutionStatus.Running }),
          claimExecutionId: () => Promise.resolve(true),
        },
      });
      const state = memory();
      expect(await swept(surface, { ...state, onLeft: undefined })).toBe(1);
      expect((await backend.leases.erasureJobOf("job-blocked"))?.status).toBe("blocked");
    });

    it("keeps a failed job beyond the current page when more unfinished jobs remain", async () => {
      const backend = make();
      const state = memory();
      for (let n = 0; n < 22; n += 1) await opened(backend, `job-${String(n)}`, `t-${String(n)}`);
      const now = backend.clock.now().getTime();
      state.failed.set("job-21", { until: now + minutes(5), pause: minutes(5) });

      await swept(backend.surface({}), { ...state, isStopped: () => true });

      expect(state.failed.has("job-21")).toBe(true);
    });
  },
);
