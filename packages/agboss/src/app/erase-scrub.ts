import { isScrubbable, type StorageScrub } from "../infrastructure/execution-erasure.js";
import { ms } from "../units/index.js";
import { EraseStatus, type EraseReport } from "./erase-types.js";
import type { EraseSurface } from "./erase-surface.js";
import { targetOf } from "./store-call-bound.js";

/**
 * The last step before an erasure completes (#1471 AC7, Decision 118): every file a store of the request lives on is
 * rewritten, and its write-ahead log checkpointed and truncated, so an erased or anonymised value is left neither in the
 * unused space of the file nor in the log. Another connection can hold the file or the log; both are tried again a few
 * times, and what never completes is said in the report — never "completed" plain.
 */

const TRIES = 5;
const PAUSE = ms(100);

/** A file that may still hold erased bytes: in its log, or — with why it was not rewritten — in the file itself. */
export type Residue = Omit<StorageScrub, "isClean">;

/** The files still not clean after the tries: the lease store's and every store's own, once each. */
export async function residueOf(surface: EraseSurface): Promise<readonly Residue[]> {
  const stores = [surface.leases, ...Object.values(surface.stores)].map(targetOf);
  let pending = stores.filter(isScrubbable);
  // one object for the whole request: a file many stores live on is rewritten for it once
  const erasure = {};
  const unclean = new Map<string, Residue>();
  for (let attempt = 0; attempt < TRIES && pending.length > 0; attempt += 1) {
    if (attempt > 0) await surface.clock.sleep(PAUSE);
    unclean.clear();
    const next: typeof pending = [];
    for (const store of pending) {
      const { isClean, ...found } = await store.scrubStorage({ erasure });
      if (!isClean) {
        unclean.set(found.file, found);
        next.push(store);
      }
    }
    pending = next;
  }
  // Stryker disable next-line EqualityOperator: equivalent: unclean is a Map keyed by file so compared entries always have distinct file names
  return [...unclean.values()].sort((a, b) => (a.file < b.file ? -1 : 1));
}

const noticeLogs = (files: readonly string[]): string =>
  `the write-ahead log of ${files.join(", ")} could not be truncated (another connection holds it): an erased value may remain in the log until it is checkpointed — run PRAGMA wal_checkpoint(TRUNCATE) on the file once its readers are closed`;

const noticeRewrite = (file: string, problem: string): string =>
  `${file} was not rewritten (${problem}): bytes of an erased value may remain in its unused space — the next retention sweep tries again; or run VACUUM and then PRAGMA wal_checkpoint(TRUNCATE) on the file while nobody uses it`;

function noticesOf(residue: readonly Residue[]): readonly string[] {
  const logs = residue.filter(({ rewriteProblem }) => rewriteProblem === undefined);
  return [
    ...(logs.length === 0 ? [] : [noticeLogs(logs.map(({ file }) => file))]),
    ...residue.flatMap(({ file, rewriteProblem }) =>
      rewriteProblem === undefined ? [] : [noticeRewrite(file, rewriteProblem)],
    ),
  ];
}

/** The report as it is when no file kept residue; else completed *with residue*, naming the files. */
export function withResidue(report: EraseReport, residue: readonly Residue[]): EraseReport {
  if (residue.length === 0 || report.status !== EraseStatus.Completed) return report;
  return {
    ...report,
    status: EraseStatus.CompletedWithResidue,
    residue: residue.map(({ file }) => file),
    notices: [...report.notices, ...noticesOf(residue)],
  };
}
