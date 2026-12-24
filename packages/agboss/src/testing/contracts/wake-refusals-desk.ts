import type { DemandQuery } from "../../infrastructure/wake-demand.js";
import type { WakeDemandLeases } from "../../infrastructure/wake-demand-leases.js";
import type { WakeRefusal, WakeRefusalKind, WakeRow } from "../../infrastructure/wake-refusals.js";
import { StoreConformanceError } from "./store-conformance-check.js";
import { RESTING_PAUSE, treeOf, type PausePlan, type TreePlan } from "./wake-demand-data.js";
import { plantTrees } from "./wake-demand-plant.js";
import type { DemandWorld } from "./wake-demand-world.js";
import { refusalOf, rowsOf } from "./wake-refusals-plant.js";

/** What a case says of its tree. */
export type Fields = Partial<Omit<TreePlan, "id">>;
/** A tree resting at one pause. */
export const at = (pause: Partial<PausePlan>): Fields => ({
  record: "paused",
  lease: "released",
  pause: { ...RESTING_PAUSE, ...pause },
});

export const RUNNING: Fields = { record: "running", lease: "released" };
export const QUEUED: Fields = { rootRow: "queued", record: "queued" };

const CALLS = [
  "wakeVersionOf",
  "refuseWake",
  "countRefusedWork",
  "sweepWakeRefusals",
  "findWaitingRows",
] as const;
type Leases = DemandWorld["stores"]["leases"];
type RefusingLeases = Leases & Required<Pick<WakeDemandLeases, (typeof CALLS)[number]>>;
const keepsRefusals = (leases: Leases): leases is RefusingLeases =>
  CALLS.every((call) => leases[call] !== undefined);

/** One rule of the refusals, by its name. */
export type RefusalCases = Readonly<Record<string, (desk: RefusalDesk) => Promise<void>>>;

/** The stores of one case and the tree `tree-1` in them, whose work is refused. */
export class RefusalDesk {
  constructor(readonly world: DemandWorld) {}

  get leases(): RefusingLeases {
    const { leases } = this.world.stores;
    if (!keepsRefusals(leases))
      throw new StoreConformanceError({ problems: ["the lease store keeps no refusals of work"] });
    return leases;
  }

  planted(fields: Fields): Promise<void> {
    return plantTrees(this.world.stores, [treeOf("tree-1", fields)], this.world.clock);
  }

  row(kind: WakeRefusalKind): WakeRow {
    const found = rowsOf(treeOf("tree-1"))[kind];
    if (found === undefined) throw new Error(`no row of ${kind}`);
    return found;
  }

  async demand(query: DemandQuery = {}): Promise<number> {
    return (await this.world.demand(query)).totalWakeDemand;
  }

  async versionOf(row: WakeRow): Promise<string> {
    const version = await this.leases.wakeVersionOf(row);
    if (version === undefined) throw new Error(`no version of ${row.kind} ${row.rowId}`);
    return version;
  }

  async refuse(kind: WakeRefusalKind, fields?: Partial<WakeRefusal>): Promise<boolean> {
    const row = this.row(kind);
    return this.leases.refuseWake(refusalOf(row, await this.versionOf(row), fields));
  }

  async refusedCount(): Promise<number> {
    return (await this.leases.countRefusedWork()).reduce((sum, { count }) => sum + count, 0);
  }
}
