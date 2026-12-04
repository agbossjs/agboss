---
section: Added
issue: 1470
---

**Every store class declares a data map** (#1470, ADR-0037): `static dataMap: DataMap` names the collections the store keeps, what each column holds (`DataKind`: payload, identity, amount, none), how erasure treats the rows (`ErasureAction`: delete, payload-tombstone, clear-field, keep), the column each key (`DataKey`: tenant, owner, thread, execution) is carried in, and where an actor's identity sits. A listed store without one is refused at assembly (`[store.data-map-missing]`; `NO_DATA` for a store that keeps nothing of a person), and `agboss describe` prints the map. Breaking for a store written outside the core: declare `dataMap` (the PostgreSQL, MongoDB and Redis stores follow). The in-memory and SQLite stores declare theirs; a test pins that the SQLite tables and columns and the maps name the same things.
