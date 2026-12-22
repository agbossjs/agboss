import { expect } from "vitest";
import { ExecutionError } from "../../core/error-families/run-errors.js";
import { OutboundCallLeaseState } from "../../infrastructure/execution-audit-log.repository.js";
import { ErasureKind } from "../../infrastructure/execution-erasure.js";
import type {
  ExecutionLease,
  ExecutionLeaseRepository,
} from "../../infrastructure/execution-lease.repository.js";
import { days, seconds } from "../../units/index.js";
import type { ContractCase, ContractGroup } from "./define.js";
import { effectKeyForTesting } from "./effect-key.js";
import {
  keyOf,
  leaseOf,
  rejectionOf,
  writing,
  type FencedEffectTarget,
  type WriteCount,
} from "./fenced-effect-data.js";
import type { OutboundCallTarget } from "./outbound-call-data.js";
import { fencedCalls } from "./outbound-call-refusal.cases.js";
import { collect } from "./execution-lease-fence-gc.cases.js";
import type { VirtualClock } from "../clock.js";

/**
 * A late write after the GC of an ended tree's rows (#1689, decision C): once the tree's lease row and its fence row are gone,
 * a fenced write of the tree at the token its last holder had — a retried call, a zombie that slept through the horizon — is
 * refused (`ExecutionError.Fenced`) and writes nothing, never let through for want of a row to refuse it. A lease store that
 * collects nothing (the default) keeps both rows, and the write is refused all the same.
 */

const OWNER = "owner-late";
const THREAD = "thread-late";

/** The tree claimed with an owner and a thread (so it has a fence row), its lease taken. */
export async function claimedAndTaken(
  leases: ExecutionLeaseRepository,
  root: string,
): Promise<ExecutionLease> {
  await leases.claimExecutionId({
    tenantId: "default",
    executionId: root,
    rootExecutionId: root,
    ownerId: OWNER,
    threadId: THREAD,
  });
  return leaseOf({ leases }, root);
}

/**
 * The lease released, then a day later the ended tree's lease row and fence row collected (no store asked holds data: the
 * case is about the rows, not the probes). Whether the fence row went: a store that collects nothing says `false`.
 */
export async function releasedAndCollected(
  leases: ExecutionLeaseRepository,
  clock: VirtualClock,
  lease: ExecutionLease,
): Promise<boolean> {
  await leases.release(lease);
  await clock.advance(days(1));
  const swept = await leases.deleteEndedTreeMetadataBefore(clock.now(), 10, () =>
    Promise.resolve(true),
  );
  const gone = await collect(leases, clock.now(), 10, () => Promise.resolve(false));
  const found = await leases.treesOfScope(
    { kind: ErasureKind.Owner, tenantId: "default", ownerId: OWNER },
    { limit: 10 },
  );
  // what went is not found by the owner any more; what stayed still is
  expect(found.items.map(({ rootExecutionId }) => rootExecutionId)).toEqual(
    gone.length === 0 ? [lease.rootExecutionId] : [],
  );
  // #1689 review: the collected tree is never taken again — no new holder at token 1 for the old token 1 to write under
  // (a store that sweeps no lease row keeps it released: the next take is a new holder at a higher token)
  if (swept.length > 0)
    expect(
      await leases.acquire(lease.tenantId, lease.rootExecutionId, seconds(30)),
    ).toBeUndefined();
  return gone.length > 0;
}

/** The fenced-effect contract's late write after the GC. */
export const fencedEffectLateWriteCases = (): ContractGroup<FencedEffectTarget> => ({
  title: "a late write after the GC of the tree's rows (#1689)",
  isFencing: true,
  cases: [
    {
      name: "#1689: a write at the lease's own token under another holder's name is refused (the holder is compared, not only the token)",
      run: async ({ first, second }) => {
        const lease = await leaseOf(first, "holder-checked");
        const count: WriteCount = { runs: 0 };
        const intruder = effectKeyForTesting(keyOf(lease), { holderInstanceId: "an-intruder" });

        const refused = await rejectionOf(
          first.effects.runOnce(intruder, writing(first.rows, "intruder", count)),
        );

        expect(refused).toBeInstanceOf(ExecutionError.Fenced);
        expect(count.runs).toBe(0);
        expect(await second.rows.committed()).toEqual([]);
      },
    },
    {
      name: "#1689: once the ended tree's lease row and fence row are collected, a write at its last token is refused and writes nothing",
      run: async ({ clock, first, second }) => {
        const lease = await claimedAndTaken(first.leases, "late-effect");
        await releasedAndCollected(second.leases, clock, lease);
        const count: WriteCount = { runs: 0 };

        // the key names its old holder too: a missing lease row refuses it as it refuses a key that names none
        const late = effectKeyForTesting(keyOf(lease), {
          holderInstanceId: lease.holderInstanceId,
        });
        const refused = await rejectionOf(
          first.effects.runOnce(late, writing(first.rows, "late", count)),
        );

        expect(refused).toBeInstanceOf(ExecutionError.Fenced);
        expect(count.runs).toBe(0);
        expect(await second.rows.committed()).toEqual([]);
      },
    },
  ],
});

/** The outbound-call contract's late writes after the GC: every fenced method. */
export const outboundLateWriteCases = (): ContractGroup<OutboundCallTarget> => ({
  title: "a late write after the GC of the tree's rows (#1689)",
  isFencing: true,
  cases: [
    {
      name: "#1689 re-review: leaseStateOf of a lease that names another holder at the live token is Ended, never Live — and closes nothing",
      run: async ({ first, second }) => {
        const lease = await leaseOf(first, "state-of-holder");
        const asked = {
          tenantId: lease.tenantId,
          leaseExecutionId: lease.rootExecutionId,
          token: lease.token,
        };

        expect(await second.calls.leaseStateOf({ ...asked, holderInstanceId: "an-intruder" })).toBe(
          OutboundCallLeaseState.Ended,
        );
        expect(
          await second.calls.leaseStateOf({ ...asked, holderInstanceId: lease.holderInstanceId }),
        ).toBe(OutboundCallLeaseState.Live);
        expect(await second.calls.leaseStateOf(asked)).toBe(OutboundCallLeaseState.Live);
        // a key with no lease row is Ended whoever is named
        expect(
          await second.calls.leaseStateOf({
            ...asked,
            leaseExecutionId: "state-of-no-lease",
            holderInstanceId: lease.holderInstanceId,
          }),
        ).toBe(OutboundCallLeaseState.Ended);
      },
    },
    ...fencedCalls().map(([method, call]): ContractCase<OutboundCallTarget> => ({
      name: `#1689: once the ended tree's lease row and fence row are collected, ${method} at its last token is refused`,
      run: async ({ clock, first, second }) => {
        const lease = await claimedAndTaken(first.leases, `late-${method}`);
        await releasedAndCollected(second.leases, clock, lease);

        const late = effectKeyForTesting(keyOf(lease), {
          holderInstanceId: lease.holderInstanceId,
        });
        const refused = await rejectionOf(call(first, late));

        expect(refused).toBeInstanceOf(ExecutionError.Fenced);
      },
    })),
  ],
});
