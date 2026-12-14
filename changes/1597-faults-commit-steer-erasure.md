---
section: Fixed
issue: 1597
---

**The faults kit cuts a MySQL COMMIT sent with query attributes, and the lease contract checks a directive's
erasure** (#1597): `mysql2` 3.26 talking to MySQL 8.0.23+ (CLIENT_QUERY_ATTRIBUTES) puts the empty attributes'
prefix `0x00 0x01` between COM_QUERY's `0x03` and the statement, so the kit's COMMIT matcher never matched and
the commit-answer scenarios (s23, s23c and its sabotage) cut nothing on MySQL. The matcher now takes that exact
prefix or none, nothing else. `executionLeaseContract` now runs the erasure's side of an operator's pending
directive (#1529), which it defined but never ran: a steer is refused while an erasure blocks the tree's keys
(`ErasureInProgressError`) and for good once it is erased (`ExecutionError.Erased`), and `markErased` clears the
pending directive. Migration for a store of your own: none if it already clears the directive in `markErased`
and checks the erasure's block in `recordSteer`; the three cases now fail a store that does not.
