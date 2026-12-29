/**
 * #1471 (Decisions 118 and 122), the findings of the privacy review, on the in-memory defaults and on SQLite: the
 * erased bytes are gone from the write-ahead log before an erasure says "completed" (and a log that cannot be truncated
 * is said); a rotation leaves the rewrite readable under every key; a key that no instance holds any more refuses
 * instead of guarding blind; a tenant's erasure takes the actor jobs and their seals with it; one job that cannot be
 * finished never stops the sweep; an organisation asked for while a job runs is never left raw; the report says what an
 * actor's identity as an owner leaves and which pauses have only a pseudonym to answer them.
 */
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { eraseDataIn } from "../../src/app/erase-data.js";
import { anonymisablesOf } from "../../src/app/erase-surface.js";
import { DataKind, ErasureAction } from "../../src/infrastructure/data-map.js";
import { anonymisedTurns } from "../../src/infrastructure/turn-store-actors.js";
import { ErasureError } from "../../src/app/erase-scope.js";
import { type EraseSurface } from "../../src/app/erase-surface.js";
import { EraseStatus } from "../../src/app/erase-types.js";
import { ActorKeyMismatchError } from "../../src/core/erasure-errors.js";
import { ActorKeyring } from "../../src/infrastructure/actor-keys.js";
import {
  ErasureStatus,
  isAnonymisable,
  type AnonymisableStore,
} from "../../src/infrastructure/execution-erasure.js";
import type { NewTurn } from "../../src/turns/index.js";
import { usd } from "../../src/units/index.js";
import { pauseOf } from "../../src/testing/contracts/paused-execution-data.js";
import {
  BACKENDS,
  KEY,
  eraseActor,
  inMemoryBackend,
  sqliteBackend,
  swept,
  type ActorBackend,
} from "./erase-actor.fixture.js";

const ACTOR = "emp-7";
const OTHER = "emp-8";

const pauseNaming = (
  id: string,
  tenantId = "acme",
  assignees: readonly string[] = [ACTOR, OTHER],
) => ({
  ...pauseOf(id, `run-1:s:1:${id}`),
  tenantId,
  assignees: [...assignees],
});

const turnOf = (threadId: string, task: string): NewTurn => ({
  ...{ runId: `run-${task}`, threadId, tenantId: "acme", workflow: "b", task, status: "answered" },
  ...{ replyWith: `finish ${task}`, stopReason: "", route: [], steps: [], costUsd: usd(0) },
  ...{
    promptVersion: "p",
    modelVersion: "m",
    replayOf: null,
    configVersion: null,
    configHash: null,
  },
});

/** A surface whose `crashAt`-th store call dies, and whose stores tell `onStore` what they are asked. */
function dyingSurface(
  backend: ActorBackend,
  at: { readonly crashAt?: number; readonly keyring?: ActorKeyring; readonly failFor?: string },
): EraseSurface {
  const base = backend.surface({ ...(at.keyring === undefined ? {} : { keyring: at.keyring }) });
  let calls = 0;
  const stores = Object.fromEntries(
    Object.entries(base.stores).map(([name, store]) => {
      const original = (store as AnonymisableStore).anonymiseActor.bind(store);
      const anonymise: AnonymisableStore["anonymiseActor"] = (request) => {
        if (at.crashAt === calls) throw new Error("the instance died");
        calls += 1;
        if (request.tenantId === at.failFor) throw new Error("the store is down");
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

describe("#1471 H1: the log of the file is clean before an erasure completes (SQLite)", () => {
  const backend = sqliteBackend;

  it("a reader of another connection that holds the log is told: completed-with-residue, never plain completed", async () => {
    const sqlite = backend();
    await sqlite.pauses.findOrCreateByStepKey(pauseNaming("p1"));
    const path = sqlite.connection?.path ?? "";
    const reader = new DatabaseSync(path);
    reader.exec("BEGIN");
    reader.prepare("SELECT COUNT(*) FROM pauses").get();
    try {
      // the pauses between the tries are not waited for: the reader stays
      const clock = {
        now: () => sqlite.clock.now(),
        monotonicNow: () => sqlite.clock.monotonicNow(),
        sleep: () => Promise.resolve(),
      };
      const report = await eraseActor(sqlite, { tenantId: "acme", actorId: ACTOR }, undefined, {
        clock,
      });
      expect(report.status).toBe(EraseStatus.CompletedWithResidue);
      expect(report.residue).toStrictEqual([path]);
      expect(report.notices.join(" ")).toContain("wal_checkpoint");
    } finally {
      reader.exec("ROLLBACK");
      reader.close();
    }
  });

  /** What the file owes, and up to where it was rewritten. */
  const debtsOf = (sqlite: ActorBackend): { owed: number; done: number } =>
    sqlite.connection?.database.prepare("SELECT owed, done FROM agboss_file_rewrites").get() as {
      owed: number;
      done: number;
    };

  it("an actor's anonymisation owes a rewrite in the store, and asked again owes no other", async () => {
    const sqlite = backend();
    const { pauses } = sqlite;
    if (!isAnonymisable(pauses)) throw new Error("the pauses are not anonymisable");
    await pauses.findOrCreateByStepKey(pauseNaming("p1"));
    const [rewrite] = KEY.rewritesOf("acme", ACTOR, {
      pseudonym: KEY.pseudonymOf("acme", ACTOR),
      anonymiseOrgId: false,
    });

    const asked = { tenantId: "acme", actorId: ACTOR, keyring: KEY, rewrite };
    await pauses.anonymiseActor(asked);
    const { owed, done } = debtsOf(sqlite);
    expect([owed > 0, done]).toEqual([true, 0]);

    await pauses.anonymiseActor(asked);
    expect(debtsOf(sqlite)).toEqual({ owed, done });
  });

  it("a completed actor request paid for its rows; the sealed id, wiped at its end, is the next sweep's", async () => {
    const sqlite = backend();
    await sqlite.pauses.findOrCreateByStepKey(pauseNaming("p1"));

    const report = await eraseActor(sqlite, { tenantId: "acme", actorId: ACTOR });

    expect(report.status).toBe(EraseStatus.Completed);
    const { owed, done } = debtsOf(sqlite);
    expect([done > 0, owed - done]).toEqual([true, 1]);
  });

  it("the rewrite keeps the place of every Turn: what a compaction has read stays read, the rest unread", async () => {
    const sqlite = backend();
    const { records } = sqlite;
    const database = sqlite.connection?.database;
    await sqlite.pauses.findOrCreateByStepKey(pauseNaming("p1"));
    const of = { tenantId: "acme", workflow: "b" };
    const [gone, thread] = [await records.createThread(of), await records.createThread(of)];
    const turns = [];
    for (let at = 1; at <= 7; at += 1) {
      await records.append(turnOf(gone, `gone-${String(at)}`));
      turns.push(await records.append(turnOf(thread, `t${String(at)}`)));
    }
    const [first, , , fourth] = turns;
    if (first === undefined || fourth === undefined) throw new Error("no turns");
    await records.addSummary({
      ...{ ...of, threadId: thread, memory: "m", fromTurnId: first.id, toTurnId: fourth.id },
      ...{ turns: 4, text: "so far", costUsd: usd(0) },
    });
    // gaps before, between and after what the summary covers: a renumbering would move every Turn
    database?.prepare("DELETE FROM terns WHERE thread_id = ?").run(gone);
    const places = "SELECT rowid AS place, id FROM terns ORDER BY rowid";
    const before = database?.prepare(places).all();
    const unread = async () =>
      (await records.uncovered("acme", thread, "m")).map(({ task }) => task);
    expect(await unread()).toEqual(["t5", "t6", "t7"]);

    await eraseActor(sqlite, { tenantId: "acme", actorId: ACTOR });

    // VACUUM keeps the undeclared rowids of a table only while it has an index: a summary stores those of its Turns
    expect(database?.prepare("PRAGMA index_list(terns)").all()).not.toEqual([]);
    expect(debtsOf(sqlite).done).toBeGreaterThan(0);
    expect(database?.prepare(places).all()).toEqual(before);
    expect(await unread()).toEqual(["t5", "t6", "t7"]);
    expect(
      await records.pruneThreadTurns(
        "acme",
        thread,
        [{ maxTurns: 3 }],
        [{ memory: "m", summaries: 1 }],
      ),
    ).toEqual({ removed: 4, unsummarised: 0 });
    expect(await unread()).toEqual(["t5", "t6", "t7"]);
  });

  it("a tenant's erasure leaves no erased text in the file or its log", async () => {
    const sqlite = backend();
    await sqlite.pauses.findOrCreateByStepKey(pauseNaming("p9", "acme", ["emp-secret-9"]));
    expect(sqlite.fileHolds("emp-secret-9")).toBe(true);
    const report = await eraseDataIn(sqlite.surface(), { tenantId: "acme" });
    expect(report.status).toBe(EraseStatus.Completed);
    expect(sqlite.fileHolds("emp-secret-9")).not.toBe(true);
  });
});

describe.each(BACKENDS.map((make) => [make().name, make] as const))(
  "#1471 M1, M2: a key rotation and a lost key (%s)",
  (_name, make) => {
    const rotated = new ActorKeyring({ key: "the-next-key", previousKey: "anonymisation-key" });

    it("M1: an erasure under the new key is read by an instance still on the old one", async () => {
      const backend = make();
      await eraseActor(backend, { tenantId: "acme", actorId: ACTOR }, undefined, {
        keyring: rotated,
      });
      // the old instance (its guard works under the old key alone) writes the actor again
      backend.bindKeyring(KEY);
      await backend.pauses.findOrCreateByStepKey(pauseNaming("late"));
      const late = await backend.pauses.findByTenantIdAndPauseId("acme", "late");
      expect(late?.assignees).toStrictEqual([rotated.pseudonymOf("acme", ACTOR), OTHER]);
      expect(JSON.stringify(late)).not.toContain(ACTOR);
    });

    it("M2: a key none of the instance's keys matches refuses writes and a new request, and says why", async () => {
      const backend = make();
      await eraseActor(backend, { tenantId: "acme", actorId: ACTOR });
      const stranger = new ActorKeyring({ key: "a-different-secret" });
      backend.bindKeyring(stranger);
      await expect(backend.pauses.findOrCreateByStepKey(pauseNaming("p1"))).rejects.toBeInstanceOf(
        ActorKeyMismatchError,
      );
      await expect(
        eraseActor(backend, { tenantId: "acme", actorId: OTHER }, undefined, { keyring: stranger }),
      ).rejects.toBeInstanceOf(ActorKeyMismatchError);
      // another tenant has no rewrite: it is not refused
      await expect(
        backend.pauses.findOrCreateByStepKey(pauseNaming("q1", "globex")),
      ).resolves.toBeDefined();
      // the old key kept as the previous one is read again
      const kept = new ActorKeyring({
        key: "a-different-secret",
        previousKey: "anonymisation-key",
      });
      backend.bindKeyring(kept);
      await expect(backend.pauses.findOrCreateByStepKey(pauseNaming("p2"))).resolves.toBeDefined();
    });

    it("M2: retiring the previous key after a later request refuses while an earlier actor is readable by it alone", async () => {
      const backend = make();
      await eraseActor(backend, { tenantId: "acme", actorId: ACTOR });
      await eraseActor(backend, { tenantId: "acme", actorId: OTHER }, undefined, {
        keyring: rotated,
      });
      const retired = new ActorKeyring({ key: "the-next-key" });
      backend.bindKeyring(retired);
      // ACTOR was recorded under the old key alone: no key held reads it
      await expect(backend.pauses.findOrCreateByStepKey(pauseNaming("p1"))).rejects.toBeInstanceOf(
        ActorKeyMismatchError,
      );
    });

    it("M2: a rewrite written under both keys survives the retirement of the old one", async () => {
      const backend = make();
      await eraseActor(backend, { tenantId: "acme", actorId: ACTOR }, undefined, {
        keyring: rotated,
      });
      backend.bindKeyring(new ActorKeyring({ key: "the-next-key" }));
      await expect(backend.pauses.findOrCreateByStepKey(pauseNaming("p1"))).resolves.toBeDefined();
    });
  },
);

describe.each(BACKENDS.map((make) => [make().name, make] as const))(
  "#1471 M3, M4: stranded jobs and the sweep (%s)",
  (_name, make) => {
    it("M3: a tenant's erasure ends the tenant's unfinished actor jobs and wipes their seals", async () => {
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
      const [job] = await backend.leases.unfinishedErasures(5);
      expect(job?.sealedActorId).toBeDefined();
      const report = await eraseDataIn(backend.surface(), { tenantId: "acme" });
      expect(report.status).toBe(EraseStatus.Completed);
      const ended = await backend.leases.erasureJobOf(job?.jobId ?? "");
      expect(ended?.status).toBe(ErasureStatus.Cancelled);
      expect(ended?.sealedActorId).toBeUndefined();
      expect(await backend.leases.unfinishedErasures(5)).toStrictEqual([]);
    });

    it("M3: a job whose rewrite is gone is rebuilt from its seal and finished", async () => {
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
      backend.dropRewrites("acme");
      await backend.clock.advance("61s");
      expect(await swept(backend.surface())).toBe(1);
      expect(
        (await backend.pauses.findByTenantIdAndPauseId("acme", "p1"))?.assignees,
      ).toStrictEqual([KEY.pseudonymOf("acme", ACTOR), OTHER]);
    });

    it("M3: a wrong key never ends a job: it survives the sweep, the right instance finishes it with no raw bytes", async () => {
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
      backend.dropRewrites("acme");
      await backend.clock.advance("61s");
      const stranger = new ActorKeyring({ key: "another-applications-key" });
      const told: string[] = [];
      expect(
        await swept(backend.surface({ keyring: stranger }), {
          onFailure: (text) => told.push(text),
        }),
      ).toBe(0);
      expect(told).toHaveLength(1);
      const [job] = await backend.leases.unfinishedErasures(5);
      expect(job?.status).not.toBe(ErasureStatus.Cancelled);
      expect(job?.sealedActorId).toBeDefined();
      expect(await swept(backend.surface())).toBe(1);
      expect(
        JSON.stringify(await backend.pauses.findByTenantIdAndPauseId("acme", "p1")),
      ).not.toContain(ACTOR);
      expect(backend.fileHolds(ACTOR)).not.toBe(true);
    });

    it("M4: one job that cannot be finished never stops the others, and is told", async () => {
      const backend = make();
      const stranger = new ActorKeyring({ key: "another-applications-key" });
      // twenty jobs another key sealed, then one this instance can finish
      for (let at = 0; at < 20; at += 1)
        await expect(
          eraseActor(
            backend,
            { tenantId: `t${String(at)}`, actorId: ACTOR },
            undefined,
            dyingSurface(backend, { crashAt: 0, keyring: stranger }),
          ),
        ).rejects.toThrow("the instance died");
      await backend.pauses.findOrCreateByStepKey(pauseNaming("p1", "good"));
      await expect(
        eraseActor(
          backend,
          { tenantId: "good", actorId: ACTOR },
          undefined,
          dyingSurface(backend, { crashAt: 0 }),
        ),
      ).rejects.toThrow("the instance died");
      await backend.clock.advance("61s");
      const told: string[] = [];
      expect(await swept(backend.surface(), { onFailure: (text) => told.push(text) })).toBe(1);
      expect(told).toHaveLength(20);
      expect(await backend.leases.unfinishedErasures(50)).toHaveLength(20);
    });

    it("M4: a store that fails on one job is told, and the next job is finished", async () => {
      const backend = make();
      for (const tenantId of ["bad", "good"]) {
        await backend.pauses.findOrCreateByStepKey(pauseNaming("p1", tenantId));
        await expect(
          eraseActor(
            backend,
            { tenantId, actorId: ACTOR },
            undefined,
            dyingSurface(backend, { crashAt: 0 }),
          ),
        ).rejects.toThrow("the instance died");
      }
      await backend.clock.advance("61s");
      const told: string[] = [];
      const failing = dyingSurface(backend, { failFor: "bad" });
      expect(await swept(failing, { onFailure: (text) => told.push(text) })).toBe(1);
      expect(told).toHaveLength(1);
      expect(told[0]).toContain("the store is down");
    });

    it("M4: an instance whose key cannot open a job never holds its lease against one whose key can", async () => {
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
      expect(await swept(backend.surface({ keyring: stranger }))).toBe(0);
      expect(await swept(backend.surface())).toBe(1);
    });
  },
);

describe.each(BACKENDS.map((make) => [make().name, make] as const))(
  "#1471 L1, L2, L3, L6: the organisation, the owner, the late pause, the selector (%s)",
  (_name, make) => {
    it("L1: an organisation asked for while a job of the actor runs is refused, never completed with the raw one", async () => {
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
      await expect(
        eraseActor(backend, { tenantId: "acme", actorId: ACTOR }, { anonymiseOrgId: true }),
      ).rejects.toBeInstanceOf(ErasureError);
    });

    it("L2: the report says an actor that is also an owner keeps the owner's keys, and a dry run counts them", async () => {
      const backend = make();
      await backend.leases.claimExecutionId({
        executionId: "run-a",
        tenantId: "acme",
        ownerId: ACTOR,
        threadId: "t-1",
      });
      const dry = await eraseActor(backend, { tenantId: "acme", actorId: ACTOR }, { dryRun: true });
      expect(dry.notices.join(" ")).toContain("owner");
      expect(dry.notices.join(" ")).toContain("1 execution tree");
      const done = await eraseActor(backend, { tenantId: "acme", actorId: ACTOR });
      expect(done.notices.join(" ")).toContain("owner selector");
      expect(JSON.stringify(done)).not.toContain(ACTOR);
    });

    it("L3: a pause opened during the run whose only assignee is the pseudonym is said in the report", async () => {
      const backend = make();
      await backend.pauses.findOrCreateByStepKey(pauseNaming("p1"));
      let written = false;
      const base = dyingSurface(backend, {});
      const stores = Object.fromEntries(
        Object.entries(base.stores).map(([name, store]) => {
          const original = (store as AnonymisableStore).anonymiseActor.bind(store);
          return [
            name,
            new Proxy(store, {
              get: (target, key) =>
                key === "anonymiseActor"
                  ? async (request: Parameters<AnonymisableStore["anonymiseActor"]>[0]) => {
                      if (!written) {
                        written = true;
                        await backend.pauses.findOrCreateByStepKey(
                          pauseNaming("late", "acme", [ACTOR]),
                        );
                      }
                      return original(request);
                    }
                  : (Reflect.get(target, key, target) as unknown),
            }),
          ];
        }),
      );
      const report = await eraseActor(backend, { tenantId: "acme", actorId: ACTOR }, undefined, {
        stores,
      });
      expect(report.notices.join(" ")).toContain("only the anonymised actor as the one assignee");
      expect(report.notices.join(" ")).toContain("late");
      expect(JSON.stringify(report)).not.toContain(ACTOR);
    });

    it("L6: the git selector of the report names a command that exists, and never the id", async () => {
      const backend = make();
      const report = await eraseActor(backend, { tenantId: "acme", actorId: ACTOR });
      expect(report.outOfReach.gitEvalCases.selector).toBe("--tenant acme");
    });
  },
);

describe.each(BACKENDS.map((make) => [make().name, make] as const))(
  "#1471 L4: the in-memory stores and SQLite answer alike (%s)",
  (_name, make) => {
    it("a pause naming the actor twice has the actor as its one assignee", async () => {
      const backend = make();
      await backend.pauses.findOrCreateByStepKey(pauseNaming("p1", "acme", [ACTOR, ACTOR]));
      const dry = await eraseActor(backend, { tenantId: "acme", actorId: ACTOR }, { dryRun: true });
      expect(dry.notices.join(" ")).toContain("1 open pause names this actor as the one assignee");
    });

    it("an organisation-only pass counts no row: only the rows that named the id are counted", async () => {
      const backend = make();
      const at = new Date("2026-01-05T09:00:00.000Z");
      await backend.pauses.findOrCreateByStepKey({
        ...pauseNaming("p1"),
        trail: [
          {
            action: "reassigned",
            at,
            target: "refund-tool-approval",
            actor: { id: ACTOR, orgId: "acme-corp" },
            assignees: [ACTOR, OTHER],
          },
        ],
      });
      const first = await eraseActor(backend, { tenantId: "acme", actorId: ACTOR });
      expect(first.stores.pausedExecutions?.anonymised?.pauses).toBe(1);
      const second = await eraseActor(
        backend,
        { tenantId: "acme", actorId: ACTOR },
        { anonymiseOrgId: true },
      );
      expect(second.stores.pausedExecutions?.anonymised?.pauses).toBe(0);
      expect(
        JSON.stringify(await backend.pauses.findByTenantIdAndPauseId("acme", "p1")),
      ).not.toContain("acme-corp");
    });
  },
);

describe("#1471 L5: a store that names actors is never skipped", () => {
  it("a store with an Identity column and no actorColumns fails the request", () => {
    class Naming {
      readonly name = "naming";
      static readonly dataMap = {
        collections: {
          who: {
            erasure: ErasureAction.Keep,
            keys: {},
            columns: { actor: DataKind.Identity },
          },
        },
      };
    }
    const backend = inMemoryBackend();
    const surface = backend.surface({ stores: { naming: new Naming() } });
    expect(() => anonymisablesOf(surface)).toThrow(ErasureError);
  });

  it("a Turn store that tells no database and has no memory one cannot anonymise", async () => {
    await expect(
      anonymisedTurns(
        {},
        {
          tenantId: "acme",
          actorId: ACTOR,
          keyring: KEY,
          rewrite: KEY.rewritesOf("acme", ACTOR, { pseudonym: "p", anonymiseOrgId: false })[0],
        },
      ),
    ).rejects.toThrow("cannot anonymise");
  });
});
