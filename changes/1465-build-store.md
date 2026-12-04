---
section: Breaking
issue: 1465
---

**`ExecutionRecordRepository` has a build store** (#1465, store follow-up): `registerBuild`, `activateBuild`, `heartbeatBuild`, `retireInstance`, `liveBuilds`, `buildSequenceOf`, `findSnapshot`, `listSnapshots`, `stampExecution`, `executionBuild`, `strandedRoots`, `restingCounts` and `sweepSnapshots` and `listBuilds` (every build of an application by rank) are abstract: a store of your own, and the PostgreSQL, MongoDB and Redis stores, implement them (the contract cases are `execution-record-builds.cases.ts`, run by `storeConformance`); the in-memory and SQLite stores have them. The SQLite Turn tables gain migration 2 (the four build tables). A run paused or running under a build with no recorded build, or under another application name, keeps the 0.1.1 rule. `HoldReason` gains `NoCompatibleBuild`. The resume default changed with the guarantee that a prompt edit strands nobody: code that relied on `IncompatibleResume` after a prompt edit must say so in `onIncompatibleResume`. For the Upgrade Guide.
