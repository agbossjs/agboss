---
section: Added
issue: 1449
---

**An invariant case has a legitimate way out** (#1449, decision 119): `agboss eval deprecate --case <suite>/<case> --invariant --reason "<why>" --key <key>` retires a case that guards an invariant under no intent change (`--intent` is refused with `--invariant`; a person touches the key, a banner says what is retired first). It signs a new record kind, `ChangeKind.InvariantRetire` (`invariant-retire`), that the ledger and the gate read as a retirement; the gate accepts it only for an item whose earlier approval guards an invariant, with a reason and without an intent change (`[eval.intent-covers-invariant]` / `[eval.intent-required]` otherwise). An ordinary `retire` or `--intent` over an invariant is still refused, so no intent change ever covers an invariant. New name in `@agboss/core/internal`: `isRetirement`.
