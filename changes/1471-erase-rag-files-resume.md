---
section: Added
issue: 1471
---

**An erasure reaches the object stores and the knowledge bases, and the recovery sweep finishes one that an instance left** (#1471, ADR-0037): `LocalDiskFileRepository`, `S3FileRepository` and `InMemoryFileRepository` erase the files of the scope's trees (a file is owned by its root execution) or of a whole tenant; a `@Rag` source erases by its scope through the new optional `RagSource.deleteScope({ tenantId, scopeId?, scope })` — a `Tenant` source's passages with the tenant, an `Owner` source's with its owner or the tenant, a `Custom` source's with the tenant, `Shared` never (a source that keeps passages for the selector and has no `deleteScope` refuses the request before anything changes; `SqliteFtsRagSource` has one; the folder of documents it was built from is out of reach). Every instance's recovery sweep takes the unfinished erasure jobs whose runner's lease is over and finishes them from the progress they saved, with the options they were opened with: one report, the block released when the job completes. The swept-thread owner tombstone (`threads`, `is_swept`) of an erased owner goes with the owner, so the thread id is free again.
