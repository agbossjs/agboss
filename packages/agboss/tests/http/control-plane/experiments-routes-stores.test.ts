/**
 * #1665 + #1626: `/control/v1/experiments` end-to-end lifecycle, P1-1 wildcard paging filter,
 * P2-2 post-write `withinChange`, and CAS conflict handling on real memory and SQLite stores.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { experimentCommandsOf } from "../../../src/application/experiment-calls.js";
import { ApplicationStoppingError } from "../../../src/core/errors.js";
import { ExperimentService } from "../../../src/experiments/experiment-service.js";
import { StoreClock, StoreTimeSource } from "../../../src/infrastructure/clock.js";
import type { ExperimentRecord } from "../../../src/experiments/record.js";
import { ExperimentMode } from "../../../src/experiments/types.js";
import { ExperimentRepository } from "../../../src/infrastructure/experiment.repository.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { InMemoryExperimentRepository } from "../../../src/infrastructure/in-memory-experiment.repository.js";
import { InMemoryReflectionRollupRepository } from "../../../src/infrastructure/in-memory-reflection-rollup.repository.js";
import { InMemoryRootExecutionQueueRepository } from "../../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import { SqliteExperimentRepository } from "../../../src/infrastructure/sqlite/sqlite-experiment.repository.js";
import { SqliteRootExecutionQueueRepository } from "../../../src/infrastructure/sqlite/sqlite-root-execution-queue.repository.js";
import {
  applicationOn,
  connectionTo,
  temporarySqlitePath,
} from "../../infrastructure/contracts/store-kinds.js";
import {
  fakeApp,
  get,
  post,
  serve,
  TOKENS,
  type FakeApp,
  type Served,
} from "./listener-fixture.js";

const BASE = "/control/v1/experiments";
const validBuildSplit = (more: Record<string, unknown> = {}) => ({
  name: "canary",
  workflow: "support",
  tenantScope: "*",
  mode: ExperimentMode.BuildSplit,
  control: { buildId: "b1" },
  variants: [{ variantId: "v1", buildId: "b2", weightBps: 500, stepsBps: [1000] }],
  ...more,
});

describe.each(["memory", "sqlite"] as const)(
  "#1665: real experiments store lifecycle (%s)",
  (kind) => {
    let fake: FakeApp;
    let served: Served;
    let experiments: InMemoryExperimentRepository | SqliteExperimentRepository;
    let rootQueue: InMemoryRootExecutionQueueRepository | SqliteRootExecutionQueueRepository;
    let failRelease: Error | undefined;

    beforeEach(async () => {
      fake = fakeApp();
      failRelease = undefined;
      const appContext = applicationOn("exp-route-test");
      const storeClock = new StoreClock(StoreTimeSource.Database, fake.clock);
      if (kind === "sqlite") {
        const sqlite = connectionTo(temporarySqlitePath());
        experiments = new SqliteExperimentRepository(sqlite);
        rootQueue = new SqliteRootExecutionQueueRepository(sqlite, storeClock, appContext);
      } else {
        const db = new InMemoryDatabase();
        experiments = new InMemoryExperimentRepository(db);
        rootQueue = new InMemoryRootExecutionQueueRepository(storeClock, appContext, db);
      }
      let next = 0;
      const service = new ExperimentService({
        repository: experiments,
        now: () => fake.clock.now(),
        newId: () => `exp-${String(++next)}`,
        release: () =>
          failRelease === undefined ? Promise.resolve(0) : Promise.reject(failRelease),
      });
      const commands = experimentCommandsOf({
        service,
        infrastructure: {
          experiments,
          rootQueue,
          reflectionRollups: new InMemoryReflectionRollupRepository(new InMemoryDatabase()),
        },
        assembled: { workflows: [], reflection: undefined },
        now: () => fake.clock.now(),
        monitored: () => Promise.resolve({ monitor: false, runs: false }),
      });
      const baseResolve = fake.app.resolve.bind(fake.app);
      Object.assign(fake.app, {
        experiments: commands,
        resolve: (token: Parameters<typeof baseResolve>[0]) =>
          token === ExperimentRepository ? experiments : baseResolve(token),
      });
      served = await serve(fake);
    });

    afterEach(async () => {
      await served.stop();
    });

    it("full lifecycle plus P1-1 wildcard exclusion with exact limit paging", async () => {
      const created = await post(served, BASE, TOKENS.admin, validBuildSplit());
      expect(created.status).toBe(200);
      const id = (created.body.data as { experiment: ExperimentRecord }).experiment.experimentId;

      const scoped = await post(served, BASE, TOKENS.acme, {
        name: "profile",
        workflow: "support",
        tenantScope: "acme",
        mode: ExperimentMode.ProfileSplit,
        control: { profile: "base" },
        variants: [{ variantId: "p1", profile: "fast", weightBps: 500 }],
      });
      const scopedId = (scoped.body.data as { experiment: ExperimentRecord }).experiment
        .experimentId;

      // P1-1: wildcard exists BEFORE acme, yet limit=1 still returns acme and never "*"
      const acmeList = await get(served, `${BASE}?tenantId=acme&limit=1`, TOKENS.acme);
      expect(acmeList.status).toBe(200);
      expect(
        (acmeList.body.data as readonly ExperimentRecord[]).map((r) => r.experimentId),
      ).toEqual([scopedId]);
      // P2-1: acme cannot see wildcard by id
      expect((await get(served, `${BASE}/${id}`, TOKENS.acme)).status).toBe(404);

      expect(
        (await get(served, `${BASE}/${id}/gate?variant=v1`, TOKENS.viewer)).body.data,
      ).toMatchObject({ verdict: "hold", recommendedExitCode: 8 });
      expect(
        (
          await post(served, `${BASE}/${id}/reweight`, TOKENS.admin, {
            addVariants: [{ variantId: "v2", buildId: "b3", weightBps: 200 }],
          })
        ).status,
      ).toBe(200);
      const stepped = await post(served, `${BASE}/${id}/step`, TOKENS.admin, {
        variantId: "v1",
        fromBps: 500,
      });
      expect((stepped.body.data as ExperimentRecord).variants[0]?.weightBps).toBe(1000);
      expect(
        (
          (
            await post(served, `${BASE}/${id}/step`, TOKENS.admin, {
              variantId: "v1",
              fromBps: 500,
            })
          ).body.data as ExperimentRecord
        ).variants[0]?.weightBps,
      ).toBe(1000);
      expect(
        (await post(served, `${BASE}/${id}/abort`, TOKENS.admin, { variantId: "v2" })).status,
      ).toBe(200);
      expect(
        (await get(served, `${BASE}/${id}/gate?variant=v2`, TOKENS.viewer)).body.data,
      ).toMatchObject({ verdict: "rollback", recommendedExitCode: 5 });
      expect(
        (await post(served, `${BASE}/${id}/promote`, TOKENS.admin, { variantId: "v1" })).status,
      ).toBe(200);
      expect((await post(served, `${BASE}/${id}/close`, TOKENS.admin, {})).status).toBe(200);
      expect((await post(served, `${BASE}/${scopedId}/abort`, TOKENS.acme, {})).status).toBe(200);
    });

    it("wraps post-write release and monitored failures in withinChange and handles CAS conflict (P2-2, P2-3)", async () => {
      const created = await post(
        served,
        BASE,
        TOKENS.admin,
        validBuildSplit({
          variants: [
            { variantId: "v1", buildId: "b2", weightBps: 500, stepsBps: [1000] },
            { variantId: "v2", buildId: "b3", weightBps: 200 },
          ],
        }),
      );
      const id = (created.body.data as { experiment: ExperimentRecord }).experiment.experimentId;

      failRelease = new ApplicationStoppingError({ message: "stopping after write" });
      for (const [path, body] of [
        [`/${id}/promote`, { variantId: "v1" }],
        [`/${id}/abort`, { variantId: "v1" }],
        [`/${id}/abort`, {}],
      ] as const) {
        const answer = await post(served, `${BASE}${path}`, TOKENS.admin, body);
        expect(answer.status).toBe(500);
        expect(Reflect.get(answer.body.error ?? {}, "mayHaveRun")).toBe(true);
      }

      // create: first monitored() (pre-write check) succeeds, second (post-write warnings) throws ApplicationStoppingError
      failRelease = undefined;
      let calls = 0;
      const service2 = new ExperimentService({
        repository: experiments,
        now: () => fake.clock.now(),
        newId: () => "exp-post-write",
        release: () => Promise.resolve(0),
        monitored: () => Promise.resolve({ monitor: false, runs: false }),
      });
      Object.assign(fake.app, {
        experiments: experimentCommandsOf({
          service: service2,
          infrastructure: {
            experiments,
            rootQueue,
            reflectionRollups: new InMemoryReflectionRollupRepository(new InMemoryDatabase()),
          },
          assembled: { workflows: [], reflection: undefined },
          now: () => fake.clock.now(),
          monitored: () => {
            calls += 1;
            return calls === 1
              ? Promise.reject(new ApplicationStoppingError({ message: "stopping after create" }))
              : Promise.resolve({ monitor: false, runs: false });
          },
        }),
      });
      const failedCreate = await post(served, BASE, TOKENS.acme, {
        name: "after-create",
        workflow: "other-wf",
        tenantScope: "acme",
        mode: ExperimentMode.ProfileSplit,
        control: { profile: "base" },
        variants: [{ variantId: "v1", profile: "fast", weightBps: 500 }],
      });
      expect(failedCreate.status).toBe(500);
      expect(Reflect.get(failedCreate.body.error ?? {}, "mayHaveRun")).toBe(true);
      expect(await experiments.find("exp-post-write")).toBeDefined();

      // concurrent CAS conflict returns 409 experiment.conflict
      const origReplace = experiments.replace.bind(experiments);
      const conflictRecord = await experiments.find("exp-post-write");
      experiments.replace = () =>
        Promise.resolve({ replaced: false as const, current: conflictRecord });
      try {
        const conflicted = await post(served, `${BASE}/exp-post-write/reweight`, TOKENS.acme, {
          weights: { v1: 1000 },
        });
        expect(conflicted.status).toBe(409);
        expect(conflicted.body.error?.code).toBe("experiment.conflict");
      } finally {
        experiments.replace = origReplace;
      }
    });
  },
);
