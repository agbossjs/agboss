import { expect } from "vitest";
import { ErasureKind, type ErasureTarget } from "../../infrastructure/execution-erasure.js";
import type { FileRepository } from "../../infrastructure/file.repository.js";
import type { ContractCase } from "./define.js";
import {
  completion,
  DAY_LATER,
  fileOf,
  NINE,
  ms,
  ofText,
  sweepAt,
} from "./file-contract-support.js";

/** What an erasure of `FileRepository` leaves (#1471): nothing of a file, and nothing that says its owner ended. */

const HOUR = 3_600_000;
const FILES = [
  // one with a ttl of its own: a store may index it apart
  fileOf({ ttl: ms(HOUR / 2) }),
  fileOf({ fileId: "task-1.1", ...ofText("cccc") }),
];
/** A file of the owner that kept none before the erasure. */
const LATER = fileOf({ fileId: "task-2.0", ownerId: "task-2", ...ofText("dddd") });

/** The whole tenant `default` erased through the store's own `eraseData`. */
async function eraseTenant(files: FileRepository): Promise<void> {
  const eraseData: unknown = Reflect.get(files, "eraseData");
  if (typeof eraseData !== "function") throw new Error("the store has no eraseData");
  const target: ErasureTarget = {
    scope: { kind: ErasureKind.Tenant, tenantId: "default" },
    keys: () => Promise.resolve({ roots: ["task-1", "task-2"], threads: [] }),
  };
  await (eraseData as (target: ErasureTarget) => Promise<unknown>).call(files, target);
}

async function deleteOwners(files: FileRepository): Promise<void> {
  for (const ownerId of ["task-1", "task-2"])
    await files.deleteByOwner({ tenantId: "default", ownerId });
}

/**
 * Two owners completed, one of them with no file; `remove` twice (a repeated erasure finds nothing to do). Then the same
 * ids again, not completed: a sweep a day later that takes one of their files was told by something `remove` left.
 */
const forgets = (
  what: string,
  remove: (files: FileRepository) => Promise<void>,
): ContractCase<FileRepository> => ({
  name: `#1471: ${what} leaves nothing that says its owners completed, one that kept no file too; another tenant's completion stays`,
  run: async ({ first, second }) => {
    for (const file of FILES) await first.save(file);
    await first.save(fileOf({ tenantId: "acme" }));
    for (const owner of ["task-1", "task-2"])
      await first.markOwnerCompleted(completion(owner, NINE));
    await first.markOwnerCompleted(completion("task-1", NINE, "acme"));

    await remove(second);
    await remove(second);
    for (const file of FILES) expect(await first.findMetadata(file)).toBeUndefined();
    for (const file of [...FILES, LATER]) await first.save(file);

    expect(await second.deleteExpired(sweepAt(DAY_LATER, HOUR))).toBe(1);
    for (const file of [...FILES, LATER]) expect(await first.findMetadata(file)).toBeDefined();
    expect(await first.findMetadata(fileOf({ tenantId: "acme" }))).toBeUndefined();
  },
});

/** The erasure's cases, for `fileContract`. */
export const fileErasureCases = (): readonly ContractCase<FileRepository>[] => [
  forgets("a tenant's erasure", eraseTenant),
  forgets("deleteByOwner", deleteOwners),
  {
    name: "#1689: the completion of an owner that kept no file goes with a sweep a day after it, a workflow with no cutoff (Ttl.Forever) too",
    run: async ({ first, second }) => {
      await first.markOwnerCompleted(completion("task-2", NINE));

      const none = { now: new Date(DAY_LATER.getTime() + 1), cutoffsByWorkflow: new Map() };
      expect(await second.deleteExpired(none)).toBe(0);
      await first.save(LATER);

      expect(await second.deleteExpired(sweepAt(DAY_LATER, HOUR))).toBe(0);
      expect(await first.findMetadata(LATER)).toBeDefined();
    },
  },
  {
    name: "#1689: an owner that isLive tells the store completed, while the orphan look asks about it, keeps its file until its time is up, counted from that completion",
    run: async ({ first, second }) => {
      await first.save(LATER);
      const at = new Date(DAY_LATER.getTime() + HOUR);
      const isLive = async (): Promise<boolean> => {
        await second.markOwnerCompleted(completion("task-2", at));
        return true;
      };

      expect(await first.deleteOrphans({ createdBefore: DAY_LATER, isLive })).toBe(0);

      expect(await second.deleteExpired(sweepAt(new Date(at.getTime() + HOUR), HOUR))).toBe(0);
      expect(await first.findMetadata(LATER)).toBeDefined();
      expect(await second.deleteExpired(sweepAt(new Date(at.getTime() + HOUR + 1), HOUR))).toBe(1);
      expect(await first.findMetadata(LATER)).toBeUndefined();
    },
  },
];
