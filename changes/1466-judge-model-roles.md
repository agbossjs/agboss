---
section: Fixed
issue: 1466
---

**A judge only a suite names is asked on the model of its role** (#1466): `agboss eval` sent the role itself (`fast`, or
`default` for a judge that names no model) to the provider, and found no provider for a judge on the application's. It now
asks the model the provider names for the role, the selected profile's names included.
