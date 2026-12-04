/**
 * #1471 (ADR-0037) — the record store's side of an erasure, on the in-memory and the SQLite stores: the runs a scope
 * reaches through its thread-owner and turn tables, paged by run id, and what its erasure deletes — threads, owners,
 * turns, the status history of the threads — and leaves.
 */
import { describe, expect, it } from "vitest";
import {
  ErasureKind,
  isErasable,
  isReaching,
  type ErasureScope,
  type ErasureTarget,
} from "../../src/infrastructure/execution-erasure.js";
import { usd } from "../../src/units/index.js";
import { BACKENDS, type ActorBackend } from "../app/erase-actor.fixture.js";

type Reached = Exclude<ErasureScope, { kind: ErasureKind.Tenant }>;
const owner = (ownerId: string, tenantId = "default"): Reached => ({
  kind: ErasureKind.Owner,
  tenantId,
  ownerId,
});
const threadOf = (threadId: string, tenantId = "default"): Reached => ({
  kind: ErasureKind.Thread,
  tenantId,
  threadId,
});
const tenantOf = (tenantId = "default"): ErasureScope => ({ kind: ErasureKind.Tenant, tenantId });

/** A thread with one turn per run, and the status log the first turn started. */
async function seedThread(
  backend: ActorBackend,
  tenantId: string,
  threadId: string,
  ownerId: string | undefined,
  runs: readonly string[],
): Promise<void> {
  await backend.records.createThread({
    workflow: "wf",
    tenantId,
    threadId,
    ...(ownerId === undefined ? {} : { ownerId }),
  });
  for (const runId of runs)
    await backend.records.append(
      {
        runId,
        threadId,
        tenantId,
        workflow: "wf",
        task: "do",
        replyWith: "r",
        status: "running",
        stopReason: "",
        route: [],
        steps: [],
        costUsd: usd(0),
        promptVersion: "v1",
        modelVersion: "m",
        replayOf: null,
        configVersion: null,
        configHash: null,
      },
      { actor: "operator", reason: "start" },
    );
}

async function seed(backend: ActorBackend): Promise<void> {
  await seedThread(backend, "default", "t-1", "u-1", ["r-1", "r-2"]);
  await seedThread(backend, "default", "t-2", "u-1", ["r-3"]);
  await seedThread(backend, "default", "t-3", "u-2", ["r-4"]);
  await seedThread(backend, "default", "t-4", undefined, ["r-5"]);
  await seedThread(backend, "other", "t-1", "u-1", ["r-9"]);
}

/** The record store as the engine meets it: it tells the runs a scope reaches and erases by scope. */
const reaching = (backend: ActorBackend) => {
  const { records } = backend;
  if (!isReaching(records) || !isErasable(records)) throw new Error("not a record store");
  return records;
};

const target = (
  scope: ErasureScope,
  roots: readonly string[],
  threads: readonly string[],
): ErasureTarget => ({ scope, keys: () => Promise.resolve({ roots, threads }) });

describe.each(BACKENDS.map((make) => [make().name, make] as const))(
  "#1471: the record store under an erasure (%s)",
  (_name, make) => {
    it("tells the runs an owner reaches, a page at a time, with their threads", async () => {
      const backend = make();
      await seed(backend);
      const first = await reaching(backend).reachOfScope(owner("u-1"), { limit: 2 });
      expect(first).toStrictEqual({
        items: [
          { runId: "r-1", threadId: "t-1", ownerId: "u-1" },
          { runId: "r-2", threadId: "t-1", ownerId: "u-1" },
        ],
        next: "r-2",
      });
      const second = await reaching(backend).reachOfScope(owner("u-1"), { limit: 2, after: "r-2" });
      expect(second).toStrictEqual({ items: [{ runId: "r-3", threadId: "t-2", ownerId: "u-1" }] });
      const exact = await reaching(backend).reachOfScope(owner("u-1"), { limit: 3 });
      expect(exact.items.map((run) => run.runId)).toStrictEqual(["r-1", "r-2", "r-3"]);
      expect(exact.next).toBeUndefined();
      expect(
        (await reaching(backend).reachOfScope(owner("u-1", "other"), { limit: 5 })).items,
      ).toStrictEqual([{ runId: "r-9", threadId: "t-1", ownerId: "u-1" }]);
      expect(
        (await reaching(backend).reachOfScope(owner("nobody"), { limit: 5 })).items,
      ).toStrictEqual([]);
    });

    it("pages by the last run it shows, from the first run id there is, and shows none for no room", async () => {
      const backend = make();
      await seedThread(backend, "default", "t-1", "u-1", [
        "1-first",
        "A-second",
        "r-third",
        "s-fourth",
      ]);
      const page = await reaching(backend).reachOfScope(owner("u-1"), { limit: 3 });
      expect(page.items.map((run) => run.runId)).toStrictEqual(["1-first", "A-second", "r-third"]);
      expect(page.next).toBe("r-third");
      const none = await reaching(backend).reachOfScope(owner("u-1"), { limit: 0 });
      expect(none).toStrictEqual({ items: [] });
    });

    it("tells the runs of a thread, with its owner when it has one", async () => {
      const backend = make();
      await seed(backend);
      expect(await reaching(backend).reachOfScope(threadOf("t-1"), { limit: 5 })).toStrictEqual({
        items: [
          { runId: "r-1", threadId: "t-1", ownerId: "u-1" },
          { runId: "r-2", threadId: "t-1", ownerId: "u-1" },
        ],
      });
      expect(await reaching(backend).reachOfScope(threadOf("t-4"), { limit: 5 })).toStrictEqual({
        items: [{ runId: "r-5", threadId: "t-4" }],
      });
    });

    it("erases an owner's threads, owners, turns and status history, and no one else's", async () => {
      const backend = make();
      await seed(backend);
      const done = await reaching(backend).eraseData(
        target(owner("u-1"), ["r-1", "r-2", "r-3"], ["t-1", "t-2"]),
      );
      expect(done.erased).toMatchObject({
        threads: 2,
        thread_owners: 2,
        terns: 3,
        thread_status_transitions: 2,
      });
      expect(await backend.records.lastTurns("default", "t-1", 5)).toStrictEqual([]);
      expect(await backend.records.lastTurns("default", "t-2", 5)).toStrictEqual([]);
      expect(await backend.records.lastTurns("default", "t-3", 5)).toHaveLength(1);
      expect(await backend.records.lastTurns("default", "t-4", 5)).toHaveLength(1);
      expect(await backend.records.lastTurns("other", "t-1", 5)).toHaveLength(1);
      expect(await backend.records.statusHistory("default", "t-1")).toStrictEqual([]);
      expect(await backend.records.statusHistory("default", "t-3")).toHaveLength(1);
      expect(await backend.records.statusHistory("other", "t-1")).toHaveLength(1);
    });

    it("erases a thread's turns and status history and leaves the owner's other threads", async () => {
      const backend = make();
      await seed(backend);
      const done = await reaching(backend).eraseData(
        target(threadOf("t-1"), ["r-1", "r-2"], ["t-1"]),
      );
      expect(done.erased).toMatchObject({ threads: 1, terns: 2, thread_status_transitions: 1 });
      expect(await backend.records.lastTurns("default", "t-1", 5)).toStrictEqual([]);
      expect(await backend.records.lastTurns("default", "t-2", 5)).toHaveLength(1);
      expect(await backend.records.statusHistory("default", "t-2")).toHaveLength(1);
    });

    it("erases a tenant's every thread and status history, and no other tenant's", async () => {
      const backend = make();
      await seed(backend);
      const done = await reaching(backend).eraseData(target(tenantOf(), [], []));
      expect(done.erased).toMatchObject({
        threads: 4,
        thread_owners: 3,
        terns: 5,
        thread_status_transitions: 4,
      });
      for (const thread of ["t-1", "t-2", "t-3", "t-4"]) {
        expect(await backend.records.lastTurns("default", thread, 5)).toStrictEqual([]);
        expect(await backend.records.statusHistory("default", thread)).toStrictEqual([]);
      }
      expect(await backend.records.lastTurns("other", "t-1", 5)).toHaveLength(1);
      expect(await backend.records.statusHistory("other", "t-1")).toHaveLength(1);
    });
  },
);
