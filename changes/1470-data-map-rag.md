---
section: Added
issue: 1470
---

**A knowledge base has a data map too, and a store can prove its map** (#1470, ADR-0037): a `@Rag`'s map is derived from its `scope` (`Shared` is kept; `Tenant` and `Custom` are deleted by tenant; `Owner` by tenant and owner), or declared as `static dataMap` on its source class, and `agboss describe` prints it with the stores'. `dataMapContract({ name, stores, schema })` in `@agboss/core/testing/contracts` checks a store's map against its real tables and columns (declared keys and actor columns exist, an identity column is an actor column); the store packages run it.
