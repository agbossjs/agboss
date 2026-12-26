---
section: Changed
issue: 1301
---

**`@PiiPolicy` decorator typing without `implements`** (#1301): declarative `@PiiPolicy` classes with `deps` and `refusal(kind)` no longer rely on the exported `PiiRefusalShape` helper or `new (...args: never[]) => PiiRefusal`. The conditional refusal signature check is inlined in `@PiiPolicy` against `new (...args: ResolvedAll<D>) => PiiRefusal`, and `PiiRefusalShape` is removed from `@agboss/core` `FlowTypes`.
