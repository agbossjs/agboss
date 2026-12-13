---
section: Fixed
issue: 1565
---

**A channel under `testUnit` can use `#private` members** (#1565): `testUnit(Channel)` handed the channel out behind a proxy and
ran every method but `poll` on it, so a method touching a `#private` member of the channel's class threw. Every method now runs
on the channel itself (`poll` still under the read-only effect guard). No migration.
