---
section: Added
issue: 1465
---

**`@Application({ deployment })`: the liveness row's interval and TTL, and scale to zero** (#1465 part 2, #786, ADR-0043): `heartbeatInterval` (default `seconds(30)`), `livenessTtl` (default `seconds(150)`, five intervals; not below the interval, `[limits.timeout-invalid]` as for every timer), `scaleToZero` (default `false`) and `allowScaledToZeroOlderBuilds` (default `false`). Where no instance is alive between two requests, `scaleToZero: true` makes the builds look leave alone what rests under the highest registered build while no instance at or above its rank is alive (it is asleep), and hold what an older build left only once the build that looks has been registered for `livenessTtl`; `allowScaledToZeroOlderBuilds: true` leaves an older build's executions alone for want of a live instance (a traffic split between revisions). New public name: `ApplicationDeploymentOptions`; `BuildStore.listBuilds` answers `ListedBuild` (the rank and `registeredAt`).
