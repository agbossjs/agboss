/**
 * The snapshots whose format this build does not read, counted once each by `agboss.instance.resume.skipped_newer_format` (#1465):
 * the child claim and the root claim (#1614) both meet the same snapshot, and the count is of snapshots left to a newer
 * build, never of the queues that meet them.
 */
const counted = new WeakMap<object, Set<string>>();

/** Whether `snapshotHash` is met for the first time by the build `own`: only then is it counted. */
export function isFirstLeftToNewer(own: object, snapshotHash: string): boolean {
  const seen = counted.get(own) ?? new Set<string>();
  counted.set(own, seen);
  if (seen.has(snapshotHash)) return false;
  seen.add(snapshotHash);
  return true;
}
