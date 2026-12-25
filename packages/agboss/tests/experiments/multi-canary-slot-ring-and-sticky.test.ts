/**
 * #1665 AC1: three canaries (control 75 %, A 10 %, B 10 %, C 5 %), A to 25 %, D 5 % added, C aborted: B's slots do not move, every
 * thread (and every user of an owner-sticky experiment) already assigned stays on its variant, and C's threads go back to control.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { ExperimentRouter, type Assignment } from "../../src/experiments/experiment-router.js";
import { ExperimentService } from "../../src/experiments/experiment-service.js";
import { weightsOfRing } from "../../src/experiments/slot-ring.js";
import { ExperimentMode, type StickyBy } from "../../src/experiments/types.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExperimentRepository } from "../../src/infrastructure/in-memory-experiment.repository.js";

const NOW = new Date("2026-01-05T09:00:00.000Z");

function setup(stickyBy: StickyBy) {
  const repository = new InMemoryExperimentRepository(new InMemoryDatabase());
  const service = new ExperimentService({
    repository,
    now: () => NOW,
    newId: () => "exp-1",
    newSalt: () => "salt-1",
    release: () => Promise.resolve(0),
  });
  const create = () =>
    service.create({
      name: "models",
      workflow: "support",
      tenantScope: "acme",
      mode: ExperimentMode.ProfileSplit,
      stickyBy,
      control: { profile: "base" },
      variants: [
        { variantId: "A", profile: "haiku", weightBps: 1_000 },
        { variantId: "B", profile: "flash", weightBps: 1_000 },
        { variantId: "C", profile: "sonnet", weightBps: 500 },
      ],
    });
  const router = new ExperimentRouter({ repository, now: () => NOW });
  const route = (threadId: string, ownerId?: string) =>
    router.assign({
      tenantId: "acme",
      workflow: "support",
      threadId,
      ownerId,
      executionId: `run-${threadId}`,
    });
  return { repository, service, create, route, router };
}

const variantOf = (assignment: Assignment | undefined): string =>
  assignment?.variantId ?? "control";
const threads = Array.from({ length: 600 }, (_, at) => `thread-${String(at)}`);

describe("stickyBy thread (#1665 AC1)", () => {
  let world: ReturnType<typeof setup>;
  beforeEach(async () => {
    world = setup("thread");
    await world.create();
  });

  it("routes by the weights: about 25 % to the canaries, the rest to control", async () => {
    const seen = new Map<string, number>();
    for (const thread of threads) {
      const variant = variantOf(await world.route(thread));
      seen.set(variant, (seen.get(variant) ?? 0) + 1);
    }

    expect(seen.get("A")).toBeGreaterThan(30);
    expect(seen.get("A")).toBeLessThan(90);
    expect(seen.get("C")).toBeGreaterThan(10);
    expect((seen.get("control") ?? 0) / threads.length).toBeGreaterThan(0.68);
    expect((seen.get("control") ?? 0) / threads.length).toBeLessThan(0.82);
  });

  it("A to 25 %, D added, C aborted: every thread assigned before keeps its variant, C's go to control, B's slots do not move", async () => {
    const before = new Map<string, string>();
    for (const thread of threads) before.set(thread, variantOf(await world.route(thread)));
    const ringBefore = (await world.repository.find("exp-1"))?.slotMap ?? [];

    await world.service.reweight("exp-1", {
      weights: { A: 2_500 },
      addVariants: [{ variantId: "D", profile: "d", weightBps: 500 }],
    });
    await world.service.abortVariant("exp-1", "C", "operator");

    const record = await world.repository.find("exp-1");
    expect(weightsOfRing(record?.slotMap ?? [])).toEqual({ A: 2_500, B: 1_000, D: 500 });
    ringBefore.forEach((owner, slot) => {
      if (owner === "B") expect(record?.slotMap[slot]).toBe("B");
    });
    for (const thread of threads) {
      const was = before.get(thread);
      const now = variantOf(await world.route(thread));
      expect(now, thread).toBe(was === "C" ? "control" : was);
    }
  });

  it("a thread first seen after the change follows the new ring, and is pinned from then on", async () => {
    await world.service.reweight("exp-1", { weights: { A: 5_000 } });

    const first = await Promise.all(threads.map((thread) => world.route(`new-${thread}`)));
    await world.service.reweight("exp-1", { weights: { A: 100 } });
    const again = await Promise.all(threads.map((thread) => world.route(`new-${thread}`)));

    expect(first.filter((one) => variantOf(one) === "A").length).toBeGreaterThan(200);
    expect(again.map(variantOf)).toEqual(first.map(variantOf));
  });

  it("an assignment carries what the run needs: the experiment, the variant and its profile", async () => {
    const assigned = await Promise.all(threads.map((thread) => world.route(thread)));

    const flash = assigned.find((one) => one?.variantId === "B");
    expect(flash).toMatchObject({
      experimentId: "exp-1",
      variantId: "B",
      profile: "flash",
      mode: "profile-split",
    });
    // M1: control's own runs are told as the experiment's control arm, on no profile of their own
    expect(assigned.find((one) => one?.variantId === "control")).toEqual({
      experimentId: "exp-1",
      variantId: "control",
      mode: "profile-split",
      profile: undefined,
      buildId: undefined,
    });
    expect(assigned.every((one) => one !== undefined)).toBe(true);
  });
});

describe("stickyBy owner (#1665 AC1)", () => {
  it("one user stays on one variant across all its parallel threads, through reweights", async () => {
    const world = setup("owner");
    await world.create();
    const users = Array.from({ length: 200 }, (_, at) => `user-${String(at)}`);

    const first = new Map<string, string>();
    for (const user of users) first.set(user, variantOf(await world.route(`${user}-chat-1`, user)));
    await world.service.reweight("exp-1", { weights: { A: 4_000 } });
    await world.service.abortVariant("exp-1", "B", "operator");
    for (const user of users)
      for (const chat of ["chat-2", "chat-3"]) {
        const expected = first.get(user) === "B" ? "control" : first.get(user);
        expect(variantOf(await world.route(`${user}-${chat}`, user)), user).toBe(expected);
      }
    expect(new Set(first.values()).size).toBeGreaterThan(1);
  });

  it("with no owner the experiment sticks by the thread", async () => {
    const world = setup("owner");
    await world.create();

    const a = await world.route("thread-x");
    const b = await world.route("thread-x");

    expect(variantOf(a)).toBe(variantOf(b));
  });
});

describe("stickyBy tenant and execution (#1665)", () => {
  it("tenant: the whole tenant is on one variant", async () => {
    const world = setup("tenant");
    await world.create();

    const variants = new Set(
      await Promise.all(
        threads.slice(0, 50).map(async (thread) => variantOf(await world.route(thread))),
      ),
    );

    expect(variants.size).toBe(1);
  });

  it("execution: each run is its own subject", async () => {
    const world = setup("execution");
    await world.create();

    const variants = new Set(
      await Promise.all(
        threads.slice(0, 200).map(async (thread) => variantOf(await world.route(thread))),
      ),
    );

    expect(variants.size).toBeGreaterThan(1);
  });

  it("execution: a run answers one variant however often it is asked, and no pin is written (Q5)", async () => {
    const world = setup("execution");
    await world.create();

    const first = await Promise.all(threads.slice(0, 50).map((thread) => world.route(thread)));
    const again = await Promise.all(threads.slice(0, 50).map((thread) => world.route(thread)));

    expect(again).toEqual(first);
    expect(first.find((one) => one !== undefined)).toMatchObject({ experimentId: "exp-1" });
    for (const thread of threads.slice(0, 50))
      expect(
        await world.repository.findPin({
          tenantId: "acme",
          experimentId: "exp-1",
          kind: "execution",
          subjectKey: `run-${thread}`,
        }),
      ).toBeUndefined();
  });
});

describe("a promoted experiment (#1665, r3 answer 1)", () => {
  it("sends every root to the winner, whatever it was pinned to, until it is closed", async () => {
    const world = setup("thread");
    await world.create();
    for (const thread of threads.slice(0, 100)) await world.route(thread);

    await world.service.promote("exp-1", "B");

    const promoted = await Promise.all(threads.slice(0, 200).map((thread) => world.route(thread)));
    expect(new Set(promoted.map(variantOf))).toEqual(new Set(["B"]));
    expect(promoted[0]).toMatchObject({ experimentId: "exp-1", profile: "flash" });

    await world.service.close("exp-1");

    expect(await world.route("thread-1")).toBeUndefined();
    expect(await world.route("thread-new")).toBeUndefined();
  });
});

describe("what is not routed (#1665)", () => {
  const subject = (over: Partial<Parameters<ExperimentRouter["assign"]>[0]>) => ({
    tenantId: "acme",
    workflow: "support",
    threadId: "t1",
    executionId: "run-1",
    ...over,
  });

  it("another workflow, another tenant, an ended experiment and a shadow mirror go to control, and nothing is pinned", async () => {
    const world = setup("thread");
    await world.create();
    const { router, repository } = world;
    // every thread of a 100 % experiment is a canary's: only what is not routed is control
    await world.service.reweight("exp-1", { weights: { A: 5_000, B: 5_000, C: 0 } });

    expect(await router.assign(subject({ workflow: "billing" }))).toBeUndefined();
    expect(await router.assign(subject({ tenantId: "beta" }))).toBeUndefined();
    expect(
      await repository.findPin({
        tenantId: "beta",
        experimentId: "exp-1",
        kind: "thread",
        subjectKey: "t1",
      }),
    ).toBeUndefined();
    await world.service.abort("exp-1");
    expect(await router.assign(subject({ threadId: "t9" }))).toBeUndefined();
  });

  it("a tenant-wide experiment (*) applies to every tenant, each tenant's thread pinned on its own", async () => {
    const world = setup("thread");
    await world.service.create({
      name: "all",
      workflow: "support",
      tenantScope: "*",
      mode: ExperimentMode.ProfileSplit,
      control: { profile: "base" },
      variants: [{ variantId: "A", profile: "haiku", weightBps: 10_000 }],
    });

    expect((await world.router.assign(subject({ tenantId: "beta" })))?.variantId).toBe("A");
    expect(
      await world.repository.findPin({
        tenantId: "beta",
        experimentId: "exp-1",
        kind: "thread",
        subjectKey: "t1",
      }),
    ).toMatchObject({ variantId: "A", threadId: "t1" });
  });

  it.each([
    ["thread", "t1", { threadId: "t1", ownerId: "u1" }],
    ["owner", "u1", { threadId: undefined, ownerId: "u1" }],
    ["tenant", "acme", { threadId: undefined, ownerId: undefined }],
  ] as const)(
    "a pin by %s keeps only the keys of its own kind: an erasure of anything narrower leaves it",
    async (kind, subjectKey, keys) => {
      const world = setup(kind);
      await world.create();

      await world.router.assign(subject({ ownerId: "u1" }));

      const pin = await world.repository.findPin({
        tenantId: "acme",
        experimentId: "exp-1",
        kind,
        subjectKey,
      });
      expect({ threadId: pin?.threadId, ownerId: pin?.ownerId }).toEqual(keys);
    },
  );

  it("B3: a root whose scope an erasure covers is in no experiment, and its pin is not written", async () => {
    const world = setup("thread");
    await world.create();
    const lost = new Proxy(world.repository, {
      get: (target, property, receiver) =>
        property === "pin"
          ? () => Promise.resolve({ kind: "erased" })
          : (Reflect.get(target, property, receiver) as unknown),
    });

    const router = new ExperimentRouter({ repository: lost, now: () => NOW });

    expect(await router.assign(subject({}))).toBeUndefined();
  });

  it("a subject whose variant was aborted runs on control and is counted for no arm", async () => {
    const world = setup("thread");
    await world.create();
    await world.service.reweight("exp-1", { weights: { A: 8_000, B: 0, C: 2_000 } });
    const ofA = [];
    for (const thread of threads)
      if (variantOf(await world.route(thread)) === "A") ofA.push(thread);

    await world.service.abortVariant("exp-1", "A", "guardrail");

    expect(ofA.length).toBeGreaterThan(400);
    for (const thread of ofA) expect(await world.route(thread), thread).toBeUndefined();
  });
});
