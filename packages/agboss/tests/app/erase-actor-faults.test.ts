/**
 * #1471 (#1453 decisions 118 and 122) — the faults of an actor request, on the in-memory defaults and on SQLite: an instance
 * that dies in the middle of the request (after each store, before the end), a write that arrives while the request runs,
 * the anonymisation key that rotates between the death and the resume. Every one ends in the one same state: the actor a
 * pseudonym everywhere, no sealed id left in the job, no raw id left in the file.
 */
import { describe, expect, it } from "vitest";
import { resumedErasures } from "../../src/app/erase-data.js";
import { EraseStatus } from "../../src/app/erase-types.js";
import { type EraseSurface } from "../../src/app/erase-surface.js";
import { ActorKeyring } from "../../src/infrastructure/actor-keys.js";
import type { AnonymisableStore } from "../../src/infrastructure/execution-erasure.js";
import { pauseOf } from "../../src/testing/contracts/paused-execution-data.js";
import { BACKENDS, KEY, eraseActor, type ActorBackend } from "./erase-actor.fixture.js";

const ACTOR = "emp-7";

/** A pause of `acme` that names the actor among others. */
const pauseNaming = (id: string) => ({
  ...pauseOf(id, `run-1:s:1:${id}`),
  tenantId: "acme",
  assignees: [ACTOR, "emp-8"],
});

/** A surface whose `crashAt`-th store call dies (the instance is gone), and `before` runs ahead of each store call. */
function dyingSurface(
  backend: ActorBackend,
  at: {
    readonly crashAt?: number;
    readonly before?: () => Promise<void>;
    readonly keyring?: ActorKeyring;
  },
): EraseSurface {
  const base = backend.surface({ ...(at.keyring === undefined ? {} : { keyring: at.keyring }) });
  let calls = 0;
  const stores = Object.fromEntries(
    Object.entries(base.stores).map(([name, store]) => {
      const original = (store as AnonymisableStore).anonymiseActor.bind(store);
      const anonymise: AnonymisableStore["anonymiseActor"] = async (request) => {
        await at.before?.();
        if (at.crashAt === calls) throw new Error("the instance died");
        calls += 1;
        return original(request);
      };
      return [
        name,
        new Proxy(store, {
          get: (target, key) =>
            key === "anonymiseActor" ? anonymise : (Reflect.get(target, key, target) as unknown),
        }),
      ];
    }),
  );
  return { ...base, stores };
}

const holdsActor = async (backend: ActorBackend): Promise<string> =>
  JSON.stringify([
    await backend.pauses.findByTenantIdAndPauseId("acme", "p1"),
    await backend.pauses.findByTenantIdAndPauseId("acme", "late"),
  ]);

describe.each(BACKENDS.map((make) => [make().name, make] as const))(
  "#1471: faults of an actor request (%s)",
  (_name, make) => {
    it.each([0, 1, 2])(
      "an instance that dies at store %i is finished by another, to the one report",
      async (crashAt) => {
        const backend = make();
        await backend.pauses.findOrCreateByStepKey(pauseNaming("p1"));
        const dying = dyingSurface(backend, { crashAt });
        await expect(
          eraseActor(backend, { tenantId: "acme", actorId: ACTOR }, undefined, dying),
        ).rejects.toThrow("the instance died");
        // the rewrite is on record from the start: a write now never brings the id back
        await backend.pauses.findOrCreateByStepKey(pauseNaming("late"));
        expect(
          (await backend.pauses.findByTenantIdAndPauseId("acme", "late"))?.assignees,
        ).toStrictEqual([KEY.pseudonymOf("acme", ACTOR), "emp-8"]);
        const [unfinished] = await backend.leases.unfinishedErasures(5);
        expect(unfinished?.sealedActorId).toBeDefined();
        expect(unfinished?.sealedActorId).not.toContain(ACTOR);

        // the dead runner's lease runs out; the sweep of another instance takes the job
        await backend.clock.advance("61s");
        expect(await resumedErasures(backend.surface())).toBe(1);

        const job = await backend.leases.erasureJobOf(unfinished?.jobId ?? "");
        expect(job?.status).toBe("completed");
        expect(job?.sealedActorId).toBeUndefined();
        expect(await holdsActor(backend)).not.toContain(ACTOR);
        expect(backend.fileHolds(ACTOR)).not.toBe(true);
        const report = JSON.parse(job?.state ?? "{}") as { status: string; stores: object };
        expect(report.status).toBe(EraseStatus.Completed);
        expect(Object.keys(report.stores).sort()).toStrictEqual([
          "executionHistory",
          "pausedExecutions",
          "records",
        ]);
        // nothing is left unfinished, and the sweep has nothing more to take
        expect(await backend.leases.unfinishedErasures(5)).toStrictEqual([]);
        expect(await resumedErasures(backend.surface())).toBe(0);
      },
    );

    it("while the dead runner's lease lives another call finds the job and says it runs", async () => {
      const backend = make();
      await backend.pauses.findOrCreateByStepKey(pauseNaming("p1"));
      await expect(
        eraseActor(
          backend,
          { tenantId: "acme", actorId: ACTOR },
          undefined,
          dyingSurface(backend, { crashAt: 1 }),
        ),
      ).rejects.toThrow("the instance died");
      const again = await eraseActor(backend, { tenantId: "acme", actorId: ACTOR });
      expect(again.status).toBe(EraseStatus.Running);
      expect(await backend.leases.unfinishedErasures(5)).toHaveLength(1);
    });

    it("a write that arrives between two stores of the running request is anonymised too", async () => {
      const backend = make();
      await backend.pauses.findOrCreateByStepKey(pauseNaming("p1"));
      let written = false;
      const surface = dyingSurface(backend, {
        before: async () => {
          if (written) return;
          written = true;
          await backend.pauses.findOrCreateByStepKey(pauseNaming("late"));
        },
      });
      const report = await eraseActor(
        backend,
        { tenantId: "acme", actorId: ACTOR },
        undefined,
        surface,
      );
      expect(report.status).toBe(EraseStatus.Completed);
      expect(await holdsActor(backend)).not.toContain(ACTOR);
      expect(backend.fileHolds(ACTOR)).not.toBe(true);
    });

    it("a key that rotates between the death and the resume still opens the job and keeps the pseudonym", async () => {
      const backend = make();
      await backend.pauses.findOrCreateByStepKey(pauseNaming("p1"));
      const first = KEY.pseudonymOf("acme", ACTOR);
      await expect(
        eraseActor(
          backend,
          { tenantId: "acme", actorId: ACTOR },
          undefined,
          dyingSurface(backend, { crashAt: 1 }),
        ),
      ).rejects.toThrow("the instance died");
      const rotated = new ActorKeyring({ key: "the-next-key", previousKey: "anonymisation-key" });
      backend.bindKeyring(rotated);
      // a write under the new key still finds the old key's rewrite
      await backend.pauses.findOrCreateByStepKey(pauseNaming("late"));
      expect((await backend.pauses.findByTenantIdAndPauseId("acme", "late"))?.assignees?.[0]).toBe(
        first,
      );
      await backend.clock.advance("61s");
      // a repeated request under the new key is the same job: not a second one
      const again = await eraseActor(backend, { tenantId: "acme", actorId: ACTOR }, undefined, {
        keyring: rotated,
      });
      expect(again.status).toBe(EraseStatus.Completed);
      expect(again.selector.actorPseudonym).toBe(first);
      expect(await holdsActor(backend)).not.toContain(ACTOR);
      expect(backend.fileHolds(ACTOR)).not.toBe(true);
    });

    it("a sweep whose key does not open the sealed id leaves the job to one whose key does, and does not fail", async () => {
      const backend = make();
      await backend.pauses.findOrCreateByStepKey(pauseNaming("p1"));
      await expect(
        eraseActor(
          backend,
          { tenantId: "acme", actorId: ACTOR },
          undefined,
          dyingSurface(backend, { crashAt: 1 }),
        ),
      ).rejects.toThrow("the instance died");
      await backend.clock.advance("61s");
      const stranger = new ActorKeyring({ key: "another-applications-key" });
      expect(await resumedErasures(backend.surface({ keyring: stranger }))).toBe(0);
      expect(await backend.leases.unfinishedErasures(5)).toHaveLength(1);
      // a sweep with no key at all skips it too
      await backend.clock.advance("61s");
      expect(await resumedErasures(backend.surface({ keyring: undefined }))).toBe(0);
      await backend.clock.advance("61s");
      expect(await resumedErasures(backend.surface())).toBe(1);
      expect(await holdsActor(backend)).not.toContain(ACTOR);
    });

    it("a job nobody names an id in holds the sealed id and not the id while it waits", async () => {
      const backend = make();
      await expect(
        eraseActor(
          backend,
          { tenantId: "acme", actorId: "ghost-9" },
          undefined,
          dyingSurface(backend, { crashAt: 0 }),
        ),
      ).rejects.toThrow("the instance died");
      expect(backend.fileHolds("ghost-9")).not.toBe(true);
      const [job] = await backend.leases.unfinishedErasures(5);
      expect(job?.sealedActorId).toBeDefined();
      expect(JSON.stringify(job)).not.toContain("ghost-9");
    });
  },
);
