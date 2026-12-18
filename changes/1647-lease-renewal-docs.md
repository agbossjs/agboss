---
section: Fixed
issue: 1647
---

**The docs state the lease renewal at 7.5 s, as the code does** (#1647): CLAUDE.md, the agboss skill's
persistence reference, the Wiki pages on several instances and on cancellation, and ADR-0030-A still
said 10 s, the interval before #928 moved it to a quarter of the 30 s lease (`RENEW_EVERY`). A docs
test now reads the interval from the code and fails when a doc states another one. No code change.
