---
section: Added
issue: 1621
---

**Store boundary exports for forks and audit events** (#1621): `@agboss/core/stores` now exports `ForkOrigin` and `unrecognisedAuditEventOf` so external store packages can type fork-claim helpers and handle unrecognised audit-event kinds without importing internal modules.
