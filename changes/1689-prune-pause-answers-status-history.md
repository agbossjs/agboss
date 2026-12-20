---
section: Fixed
issue: 1689
---

**A pruned `Turn` takes its pause answers with it, and an active thread's status history keeps a window** (#1689, part 2 of #1661): when
`pruneThreadTurns` removes the ended Turns of a thread that never goes idle, the `pause_answers` of their runs go in the same transaction (a
Turn that stays, a pinned run or another Turn of the same run keeps them), and the thread's `thread_status_transitions` are cut to what the Turns kept reach back to: every transition from the start of the
oldest Turn kept on, and the one before it (no row count of its own). The last row is never removed, so `seq` and `fromStatus` stay strictly monotonic, and the status history
is no longer an unbounded read (`ExecutionRecordRepository.statusHistory`). A store of your own runs the extended `threadPruningContract`.
