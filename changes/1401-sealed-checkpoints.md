---
section: Added
issue: 1401
---

**A checkpoint is sealed at rest** (#1401): with a `piiSecret` every channel value, pending write and `metadata.writes` of a checkpoint is AES-256-GCM-encrypted (a key derived from the secret, purpose `agboss/pii/checkpoint-seal/v1`) by the application's checkpointer, over any `BaseCheckpointSaver`, so a store keeps ciphertext only. `previousPiiSecret` opens what the old key sealed and the next write re-seals; a value no key opens, or one never sealed (there is no unsealed 0.1.1 fallback), is the new `CheckpointUnsealError` (`checkpoint.unseal-failed`) and the resume fails closed with the checkpoint untouched. An application with no `piiSecret` (an instance's own key) seals nothing.

`[pii.secret-required]` now also fires — at assembly and in `agboss check` — for a durable `@DatabaseStorage` (anything but `InMemoryDatabaseStorage`, SQLite `:memory:` or a temporary file) with any `@PiiPolicy`, any `@Rag` or any project DTO field `sensitive: PiiAction.*`, even when nothing tokenizes, and no `piiSecret`; a `testWith` assembly keeps its test key.
