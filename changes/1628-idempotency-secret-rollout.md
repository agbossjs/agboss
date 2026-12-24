---
section: Fixed
issue: 1628
---

**Replacing `idempotencySecret` without stopping the application has a documented way, held by the store contracts** (#1628):
two rollouts, first the new secret as `previousIdempotencySecret`, then the two swapped
([Several instances](https://github.com/agbossjs/agboss/wiki/Several-instances)). Swapped at once, an instance that knows
the old secret alone does not find what the others wrote, and a payment can go out twice. `storeConformance` has new cases: one
business key is one call, one effect and one queued root for every two neighbouring steps, at the same moment too, and an
erased effect or call is refused under either digest. An erased call that is still open stays listed, without its texts. In memory, two instances in the two steps could run one effect twice at
the same moment: fixed. The lease contract also holds that a cluster lease taken back under an `Immediate` pause inherits its
fence (#1341).
