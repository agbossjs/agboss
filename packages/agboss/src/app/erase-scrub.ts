import { isScrubbable } from "../infrastructure/execution-erasure.js";
import { ms } from "../units/index.js";
import { EraseStatus, type EraseReport } from "./erase-types.js";
import type { EraseSurface } from "./erase-surface.js";
import { targetOf } from "./store-call-bound.js";

/**
 * The last step before an erasure completes (#1471 AC7, Decision 118): every file a store of the request lives on has
 * its write-ahead log checkpointed and truncated, so an erased or anonymised value is not left in the log (or, by a
 * checkpoint that has not run, in a page image of the file). A reader of another connection can hold the log; the
 * checkpoint is tried again a few times, and what never completes is said in the report — never "completed" plain.
 */

const TRIES = 5;
const PAUSE = ms(100);

/** The files whose log is still not clean after the tries: the lease store's and every store's own, once each. */
export async function residueOf(surface: EraseSurface): Promise<readonly string[]> {
  const stores = [surface.leases, ...Object.values(surface.stores)].map(targetOf);
  let pending = stores.filter(isScrubbable);
  const unclean = new Set<string>();
  for (let attempt = 0; attempt < TRIES && pending.length > 0; attempt += 1) {
    if (attempt > 0) await surface.clock.sleep(PAUSE);
    unclean.clear();
    const next: typeof pending = [];
    for (const store of pending) {
      const { file, isClean } = await store.scrubStorage();
      if (!isClean) {
        unclean.add(file);
        next.push(store);
      }
    }
    pending = next;
  }
  return [...unclean].sort();
}

const noticeResidue = (files: readonly string[]): string =>
  `the write-ahead log of ${files.join(", ")} could not be truncated (another connection holds it): an erased value may remain in the log until it is checkpointed — run PRAGMA wal_checkpoint(TRUNCATE) on the file once its readers are closed`;

/** The report as it is when no file kept residue; else completed *with residue*, naming the files. */
export function withResidue(report: EraseReport, files: readonly string[]): EraseReport {
  if (files.length === 0 || report.status !== EraseStatus.Completed) return report;
  return {
    ...report,
    status: EraseStatus.CompletedWithResidue,
    residue: files,
    notices: [...report.notices, noticeResidue(files)],
  };
}
