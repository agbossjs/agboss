/** What stops an erasure (`agboss erase`, #1471), each with its code, its meaning and the way on: exit code 4, conflict. */
export const ERASE_CONFLICTS: readonly (readonly [string, string, string?])[] = [
  [
    "erase.cannot-cancel",
    "an erasure past phase 1 (erasing or completed) is not called off: erased_at is irreversible",
  ],
  [
    "erase.blocked-by-open-pauses",
    "an actor is the one assignee of open pauses: nothing was changed",
    "reassign those pauses, or pass --reassign-open-pauses-to <assignee>",
  ],
  [
    "erase.blocked-by-undo",
    "an erasure waits: an execution has not drained its undo, nothing was erased and the block stays",
  ],
  [
    "erase.waiting-for-forks",
    "an erasure erased its own data and waits for the live forks of it: one still runs, or could not be erased yet",
    "check it with agboss erase status <job-id>: the recovery sweep of a running application ends it",
  ],
  [
    "erase.trees-failed",
    "some executions of an erasure could not be cancelled, read or marked (details.jobId, details.executionIds): the request is not finished and its block stays",
    "cure what they fail on and run the same command again; --abandon-undo goes past a cancel or a read that fails, never past a mark",
  ],
  [
    "erase.running",
    "another instance runs this erasure request",
    "check it with agboss erase status <job-id>",
  ],
  [
    "erase.completed-with-residue",
    "an erasure completed, but a store file may still hold erased bytes: its write-ahead log could not be truncated, or the file not rewritten (another connection held it, the disk was full, or it is larger than maxErasureRewrite)",
    "do what the notices of the report say for each file: close the other connections, run VACUUM and then PRAGMA wal_checkpoint(TRUNCATE)",
  ],
];
