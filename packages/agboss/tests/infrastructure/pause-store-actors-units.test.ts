/**
 * #1471 (pauses shard) — the in-memory pause store's anonymisation of an actor, through its public method: the
 * pauses, mailboxes and paused runs of the tenant rewritten and counted by kind.
 */
import { describe, expect, it } from "vitest";
import { ActorKeyring } from "../../src/infrastructure/actor-keys.js";
import { InMemoryPausedExecutionRepository } from "../../src/infrastructure/in-memory-paused-execution.repository.js";
import { pauseOf } from "../../src/testing/contracts/paused-execution-data.js";

describe("#1471: the in-memory pause store anonymises an actor", () => {
  it("rewrites the pauses of the tenant that name it, counts them by kind, and keeps the rest", async () => {
    const ring = new ActorKeyring({ key: "k" });
    const store = new InMemoryPausedExecutionRepository();
    const named = {
      ...pauseOf("p-1", "run-1:p-1:1:call-1"),
      assignees: ["emp-7", "emp-8"],
    } as never;
    const other = { ...pauseOf("p-2", "run-1:p-2:1:call-1"), assignees: ["emp-8"] } as never;
    await store.findOrCreateByStepKey(named);
    await store.findOrCreateByStepKey(other);
    const pseudonym = ring.pseudonymOf("default", "emp-7");
    const counts = await store.anonymiseActor({
      tenantId: "default",
      actorId: "emp-7",
      keyring: ring,
      rewrite: {
        lookupHash: ring.lookupHashesOf("default", "emp-7")[0] ?? "",
        pseudonym,
        anonymiseOrgId: false,
        keyChecks: ring.keyChecks(),
      },
    });
    expect(counts).toEqual({ pauses: 1, pause_notices: 0, paused_executions: 0 });
    const stored = async (id: string) =>
      (await store.findByTenantIdAndPauseId("default", id))?.assignees;
    expect(await stored("p-1")).toEqual([pseudonym, "emp-8"]);
    expect(await stored("p-2")).toEqual(["emp-8"]);
  });
});
