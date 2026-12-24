---
section: Fixed
issue: 1849
---

**`agboss mcp-cli --read-only` never creates, migrates or stamps a database** (#1849). A question about executions, holds, pauses or health opened the storage as the
application does: a missing SQLite file was made, and one of an older version was migrated, after which the older build refused it.

- The storage is opened for reading. One that is missing, or at a schema this build does not read, is refused with `db.schema-missing` or `db.schema-too-new` (exit 6), which name `agboss db status`.
- A store package with `SchemaSetup.MigrateOnStart` checks its schema in such a server and does not migrate it.
- Every command now reports these two refusals with these codes; they were `internal` (exit 1).
