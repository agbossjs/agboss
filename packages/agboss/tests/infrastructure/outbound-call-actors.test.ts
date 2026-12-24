/**
 * #1843 on #1471 — the operator who settled a call is an actor of the outbound call store: an anonymisation puts the
 * pseudonym in the place of their id (and organisation, when asked) in the settlements of that tenant, a settlement
 * written after it never brings the id back, and a call that is sent again or erased leaves no index row that names them.
 */
import { describe, expect, it } from "vitest";
import { ActorKeyring } from "../../src/infrastructure/actor-keys.js";
import {
  isActorKeyBound,
  isAnonymisable,
  type ActorAnonymisation,
} from "../../src/infrastructure/execution-erasure.js";
import {
  InMemoryExecutionLeaseRepository,
  type ExecutionLeaseRepository,
} from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryOutboundCallRepository } from "../../src/infrastructure/in-memory-outbound-call.repository.js";
import type { OutboundCallRepository } from "../../src/infrastructure/outbound-call.repository.js";
import type { SqliteConnection } from "../../src/infrastructure/sqlite/sqlite-connection.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteOutboundCallRepository } from "../../src/infrastructure/sqlite/sqlite-outbound-call.repository.js";
import { keyOf, leaseOf } from "../../src/testing/contracts/fenced-effect-data.js";
import { withTarget } from "../../src/testing/contracts/instance-context.js";
import { intentOf, recorded } from "../../src/testing/contracts/outbound-call-data.js";
import { settlingOf } from "../../src/testing/contracts/outbound-call-settle.cases.js";
import { storeClockOf } from "../helpers/store-clock.js";
import { storeTargets } from "./contracts/store-kinds.js";

interface Stores {
  readonly calls: OutboundCallRepository;
  readonly leases: ExecutionLeaseRepository;
  /** The SQLite file, when there is one. */
  readonly file?: SqliteConnection;
}

const KEY = new ActorKeyring({ key: "anonymisation-key" });
const ADA = { id: "ada", orgId: "bank" };

const kinds = storeTargets<Stores>(
  ({ clock, application, database }) => {
    const leases = new InMemoryExecutionLeaseRepository(storeClockOf(clock), application, database);
    return {
      leases,
      calls: new InMemoryOutboundCallRepository(storeClockOf(clock), database, leases),
    };
  },
  ({ clock, application, connection }) => {
    const file = connection();
    return {
      file,
      leases: new SqliteExecutionLeaseRepository(file, storeClockOf(clock), application),
      calls: new SqliteOutboundCallRepository(file, storeClockOf(clock)),
    };
  },
);

const settledBy = (actor: { readonly id: string; readonly orgId?: string }) => ({
  settlement: {
    outcome: "not-executed" as const,
    settledAt: "2026-01-01T00:00:00.000Z",
    actor,
    reason: "ada looked it up",
  },
});

const requestOf = (id: string, anonymiseOrgId = false): ActorAnonymisation => ({
  tenantId: "default",
  actorId: id,
  keyring: KEY,
  rewrite: KEY.rewritesOf("default", id, {
    pseudonym: KEY.pseudonymOf("default", id),
    anonymiseOrgId,
  })[0],
});

async function anonymised(stores: Stores, request: ActorAnonymisation) {
  if (!isAnonymisable(stores.calls) || !isActorKeyBound(stores.calls))
    throw new Error("the store names actors and cannot anonymise them");
  stores.calls.bindActorKeyring(KEY);
  return stores.calls.anonymiseActor(request);
}

/** The ids the SQLite actor index holds for the calls. */
const indexed = ({ file }: Stores): readonly string[] | undefined =>
  file?.database
    .prepare("SELECT actor_id FROM agboss_actor_index WHERE store = 'outbound_calls' ORDER BY ref")
    .all()
    .map((row) => String(row.actor_id));

describe.each(kinds.map((kind) => [kind.name, kind] as const))(
  "#1843: the operator who settled a call (%s)",
  (_name, kind) => {
    it(
      "is replaced by the pseudonym in every settlement of the tenant; another operator's id and the reason stay",
      withTarget(kind, async ({ first }) => {
        const lease = await leaseOf(first);
        const [one, two, other] = ["one", "two", "other"].map((name) => keyOf(lease, name));
        if (one === undefined || two === undefined || other === undefined) throw new Error("none");
        for (const key of [one, two, other]) await recorded(first, key);
        await first.calls.settle(settlingOf(one, settledBy(ADA)));
        await first.calls.settle(settlingOf(two, settledBy(ADA)));
        await first.calls.settle(settlingOf(other, settledBy({ id: "bob" })));

        const pseudonym = KEY.pseudonymOf("default", "ada");
        expect(await anonymised(first, requestOf("ada"))).toEqual({ outbound_calls: 2 });
        const found = await first.calls.findAllByTenantIdAndRootExecutionId(
          "default",
          intentOf(one).rootExecutionId,
        );
        expect(found.map((call) => call.settlement)).toEqual([
          settledBy({ id: pseudonym, orgId: "bank" }).settlement,
          settledBy({ id: pseudonym, orgId: "bank" }).settlement,
          settledBy({ id: "bob" }).settlement,
        ]);
        if (first.file !== undefined) expect(indexed(first)).toEqual([pseudonym, pseudonym, "bob"]);
        // the same request again finds nothing left; the organisation, asked for later, goes too
        expect(await anonymised(first, requestOf("ada"))).toEqual({ outbound_calls: 0 });
        await anonymised(first, requestOf("ada", true));
        const [again] = await first.calls.findAllByTenantIdAndRootExecutionId(
          "default",
          intentOf(one).rootExecutionId,
        );
        expect(again?.settlement?.actor).toEqual({
          id: pseudonym,
          orgId: KEY.orgPseudonymOf("default", "bank"),
        });
      }),
    );

    it(
      "never comes back: a settlement written after the anonymisation keeps the pseudonym",
      withTarget(kind, async ({ first }) => {
        const key = keyOf(await leaseOf(first));
        await recorded(first, key);
        await anonymised(first, requestOf("ada"));

        expect(await first.calls.settle(settlingOf(key, settledBy(ADA)))).toBe(true);
        const kept = await first.calls.findByTenantIdAndIdempotencyKey(
          "default",
          intentOf(key).idempotencyKey,
        );
        expect(kept?.settlement?.actor?.id).toBe(KEY.pseudonymOf("default", "ada"));
      }),
    );

    it(
      "another tenant's calls are left as they are",
      withTarget(kind, async ({ first }) => {
        const key = keyOf(await leaseOf(first));
        await recorded(first, key);
        await first.calls.settle(settlingOf(key, settledBy(ADA)));

        expect(await anonymised(first, { ...requestOf("ada"), tenantId: "other" })).toEqual({
          outbound_calls: 0,
        });
        const kept = await first.calls.findByTenantIdAndIdempotencyKey(
          "default",
          intentOf(key).idempotencyKey,
        );
        expect(kept?.settlement?.actor).toEqual(ADA);
      }),
    );

    it(
      "a call that is sent again names nobody, and neither does its index",
      withTarget(kind, async ({ first }) => {
        const key = keyOf(await leaseOf(first));
        await recorded(first, key);
        const settling = settlingOf(key, settledBy(ADA));
        await first.calls.settle(settling);
        const { attempt, attemptOwner } = settling.expected;
        const sent = await first.calls.markPending(
          key,
          { status: settling.ending.status, attempt, attemptOwner },
          { attempt: attempt + 1, attemptOwner: "owner-2" },
        );

        expect(sent).toBe(true);
        expect((await first.calls.findByKey(key))?.settlement).toBeUndefined();
        if (first.file !== undefined) expect(indexed(first)).toEqual([]);
      }),
    );
  },
);
