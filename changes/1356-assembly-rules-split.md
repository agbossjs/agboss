---
section: Changed
issue: 1356
---

**The `assembly-rules` mutation shard is split in four** (#1356): its cold run on CI hit the 4 h limit of a job and never produced a report. Its files now run as `assembly-rules` (the application's rule list and limits, the count limits, a question's deadline and working time, a tool's expiry), `assembly-flow` (a flow's step and concurrency limits), `assembly-infra` (a provider's mode, the health check, the storage assembly, the tenant gate) and `assembly-options` (the option lists of the decorators), balanced by mutant count; every file is still mutated whole and exactly once, and the break threshold stays at 100 %.
