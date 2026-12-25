import { LEASE_FORK_CASES } from "./execution-lease-forks.cases.js";
import { expect } from "vitest";
import type { ExecutionLeaseRepository } from "../../infrastructure/execution-lease.repository.js";
import { seconds } from "../../units/index.js";
import { pingOf, registerContract, type ContractCase } from "./define.js";
import { LEASE_AUTHORITY_CASES } from "./execution-lease-authority.cases.js";
import { LEASE_CANCEL_CASES } from "./execution-lease-cancel.cases.js";
import { LEASE_MIRROR_CASES } from "./execution-lease-mirror.cases.js";
import { LEASE_PAUSE_CASES } from "./execution-lease-pause.cases.js";
import { LEASE_HOLD_CASES } from "./execution-lease-hold.cases.js";
import { LEASE_HOLD_UNKNOWN_CASES } from "./execution-lease-hold-unknown.cases.js";
import { LEASE_HOLD_CANCEL_CASES } from "./execution-lease-hold-cancel.cases.js";
import { LEASE_STEER_CASES } from "./execution-lease-steer.cases.js";
import { LEASE_STEER_ERASURE_CASES } from "./execution-lease-steer-erasure.cases.js";
import { LEASE_ERASED_MARK_CASES } from "./execution-lease-erased-marks.cases.js";
import { LEASE_STOP_CASES } from "./execution-lease-stop.cases.js";
import { LEASE_UNDO_CASES } from "./execution-lease-undo.cases.js";
import { LEASE_UNDO_CALLER_CASES } from "./execution-lease-undo-caller.cases.js";
import { LEASE_CONFIRM_CASES } from "./execution-lease-confirm.cases.js";
import { LEASE_EXPIRY_RACE_CASES } from "./execution-lease-expiry-races.cases.js";
import { LEASE_EXPIRY_CASES } from "./execution-lease-expiry.cases.js";
import { LEASE_RETIRE_EDGE_CASES } from "./execution-lease-retire-edges.cases.js";
import { LEASE_RETIRE_HOLDER_CASES } from "./execution-lease-retire-holder.cases.js";
import { LEASE_RETIRE_CASES } from "./execution-lease-retire.cases.js";
import { LEASE_IDENTITY_CASES } from "./execution-lease-identity.cases.js";
import { LEASE_TAKE_RACE_CASES } from "./execution-lease-take-races.cases.js";
import { LEASE_HOLDER_CASES } from "./execution-lease-holder.cases.js";
import { LEASE_YIELD_EDGE_CASES } from "./execution-lease-yield-edges.cases.js";
import { LEASE_YIELD_CASES } from "./execution-lease-yield.cases.js";
import type { ContractTarget } from "./instance-context.js";

/** A tree's lease for 30 s. */
const LEASE = seconds(30);

const LEASE_CASES: readonly ContractCase<ExecutionLeaseRepository>[] = [
  {
    name: "a tree's lease held by one instance is not given to the other",
    run: async ({ first, second }) => {
      const held = await first.acquire("default", "root-1", LEASE);
      const refused = await second.acquire("default", "root-1", LEASE);

      expect(held).toMatchObject({
        tenantId: "default",
        rootExecutionId: "root-1",
        holderInstanceId: "instance-1",
        token: 1,
        expiresAt: new Date("2026-01-05T09:00:30.000Z"),
        remaining: LEASE,
      });
      expect(refused).toBeUndefined();
    },
  },
  {
    name: "past the lease the other takes it with token + 1, and the old holder's renew is false",
    run: async ({ clock, first, second }) => {
      const old = await first.acquire("default", "root-1", LEASE);

      await clock.advance(seconds(31));
      const taken = await second.acquire("default", "root-1", LEASE);

      expect(taken).toMatchObject({ holderInstanceId: "instance-2", token: 2 });
      expect(old && (await first.renew(old, LEASE))).toBeUndefined();
      expect(taken && (await second.renew(taken, LEASE))).toBe(LEASE);
    },
  },
  {
    name: "a released lease is taken at once with token + 1; another tenant's tree is its own",
    run: async ({ first, second }) => {
      const held = await first.acquire("default", "root-1", LEASE);
      if (held !== undefined) await first.release(held);

      const next = await second.acquire("default", "root-1", LEASE);
      const otherTenant = await second.acquire("acme", "root-1", LEASE);

      expect(next).toMatchObject({ holderInstanceId: "instance-2", token: 2 });
      expect(otherTenant).toMatchObject({ tenantId: "acme", token: 1 });
    },
  },
  {
    name: "acquire after expiry reports the previous holder; after release it does not",
    run: async ({ clock, first, second }) => {
      const fresh = await first.acquire("default", "root-1", LEASE);
      await clock.advance(seconds(31));
      const taken = await second.acquire("default", "root-1", LEASE);
      if (taken !== undefined) await second.release(taken);
      const afterRelease = await first.acquire("default", "root-1", LEASE);

      expect(fresh?.takenOverFrom).toBeUndefined();
      expect(taken).toMatchObject({
        token: 2,
        takenOverFrom: { holderInstanceId: "instance-1", token: 1 },
      });
      expect(afterRelease).toMatchObject({ token: 3 });
      expect(afterRelease?.takenOverFrom).toBeUndefined();
    },
  },
  {
    name: "a holder that takes its own expired lease back reports itself as the previous holder",
    run: async ({ clock, first }) => {
      await first.acquire("default", "root-1", LEASE);
      await clock.advance(seconds(31));

      const again = await first.acquire("default", "root-1", LEASE);

      expect(again?.takenOverFrom).toEqual({ holderInstanceId: "instance-1", token: 1 });
    },
  },
  {
    name: "releasing a lost lease leaves the new holder's",
    run: async ({ clock, first, second }) => {
      const old = await first.acquire("default", "root-1", LEASE);
      await clock.advance(seconds(31));
      const taken = await second.acquire("default", "root-1", LEASE);

      if (old !== undefined) await first.release(old);

      expect(taken && (await second.renew(taken, LEASE))).toBe(LEASE);
      expect(await first.acquire("default", "root-1", LEASE)).toBeUndefined();
    },
  },
];

/**
 * `ExecutionLeaseRepository` (#265 AC11, Q58): one lease per tree, keyed by `(tenantId,
 * rootExecutionId)` — not given to another instance while valid (`expiresAt > now`), taken with
 * `token + 1` after it expired or was released (#695: by exactly one of two instances taking a
 * free lease at once), the old holder's `renew` then `false`; at
 * `now >= expiresAt` the lease is over for its holder too (#534: `renew`, `yield`, `reclaim` and the
 * holder's `renewNow()` refused, taken or not) — a take after expiry names the
 * expired holder (`takenOverFrom`, #501), one after a release none —; a yielded lease (#516) still
 * its holder's, renewed and refused to others until it expires, taken back with `reclaim`; a finished
 * lease (#520) never taken again, so no stale instance takes over finished work; every execution id
 * kept once (#591, `claimExecutionId`: by the id alone, one winner of a race, never removed);
 * the store's time
 * the authority (#533: run on real time with the other instance's clock off by ± lease/2, ± lease,
 * ± 10 × lease, every take and renewal answering the time left, `remaining`); an operator's pending
 * directive (#1529) and its erasure side (#1597: refused while an erasure blocks the tree's keys and for
 * good once it is erased, cleared by `markErased`); an erased tree's marks
 * (#1604: every mark write that can carry a person's data — a pause's reason, a history row — refused
 * with `ExecutionError.Erased` once `markErased` resolved); and the
 * framework's holder over it — it aborts its work when the lease is lost, renews while alive (also
 * while it waits for remote children), and a release wakes the waiting instance.
 */
export function executionLeaseContract(target: ContractTarget<ExecutionLeaseRepository>): void {
  registerContract(
    "lease contract",
    target,
    [
      { cases: LEASE_CASES },
      { title: "two takes of a free lease at once", cases: LEASE_TAKE_RACE_CASES },
      { title: "a yielded lease", cases: [...LEASE_YIELD_CASES, ...LEASE_YIELD_EDGE_CASES] },
      {
        title: "the lease's expiry, for its holder too",
        cases: [...LEASE_EXPIRY_CASES, ...LEASE_EXPIRY_RACE_CASES],
      },
      { title: "the store's time is the authority", cases: LEASE_AUTHORITY_CASES },
      { title: "a retired lease", cases: [...LEASE_RETIRE_CASES, ...LEASE_RETIRE_EDGE_CASES] },
      { title: "an execution's identity", cases: LEASE_IDENTITY_CASES },
      { title: "a fork's link to its source (#1621)", cases: LEASE_FORK_CASES },
      { title: "a tree's cancel mark", cases: LEASE_CANCEL_CASES },
      { title: "a tree's stop mark", cases: LEASE_STOP_CASES },
      {
        title: "a tree's undos and its stop",
        cases: [...LEASE_UNDO_CASES, ...LEASE_UNDO_CALLER_CASES],
      },
      { title: "a tree's external pause and fence", cases: LEASE_PAUSE_CASES },
      { title: "the mirror of a cluster's lease (#1341c)", cases: LEASE_MIRROR_CASES },
      { title: "a tree's framework hold (#1458)", cases: LEASE_HOLD_CASES },
      {
        title: "a hold of a reason this build does not know (#1851)",
        cases: LEASE_HOLD_UNKNOWN_CASES,
      },
      { title: "a cancel bound to a tree's hold (#1552)", cases: LEASE_HOLD_CANCEL_CASES },
      {
        title: "an operator's pending directive (#1529)",
        cases: [...LEASE_STEER_CASES, ...LEASE_STEER_ERASURE_CASES],
      },
      { title: "an erased tree's marks (#1604)", cases: LEASE_ERASED_MARK_CASES },
      { title: "the framework's holder of a tree's lease", cases: LEASE_HOLDER_CASES },
      { title: "the framework's holder at the lease's expiry", cases: LEASE_CONFIRM_CASES },
      { title: "the framework's take of finished work", cases: LEASE_RETIRE_HOLDER_CASES },
    ],
    pingOf,
  );
}
