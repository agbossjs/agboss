import type {
  ExecutionLease,
  ExecutionLeaseRepository,
} from "../../infrastructure/execution-lease-contract.js";
import { seconds } from "../../units/index.js";
import type { ProbeCheck } from "./define.js";
import type { TenantCapStores } from "./tenant-cap-subject.js";

/** What the cases of the shared cap (#1616) that need the leases do with them; the tenant is `A`. */

export const LEASE = seconds(30);

export const LEASES: ProbeCheck<TenantCapStores> = {
  name: "TenantCapStores.leases",
  isPresent: ({ leases }) => leases !== undefined,
  without:
    "a claimed row whose lease ran out or whose tree is held takes no place, a resumed root takes one",
};

export const leasesOf = ({ leases }: TenantCapStores): ExecutionLeaseRepository => {
  if (leases === undefined) throw new Error("the target has no leases");
  return leases;
};

export async function acquired(
  stores: TenantCapStores,
  executionId: string,
): Promise<ExecutionLease> {
  const lease = await leasesOf(stores).acquire("A", executionId, LEASE);
  if (lease === undefined) throw new Error(`the lease of ${executionId} was refused`);
  return lease;
}
