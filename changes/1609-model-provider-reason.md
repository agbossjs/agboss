---
section: Fixed
issue: 1609
---

**A provider that cannot be used says why** (#1609): a failed `GET /models` (its status, or what is wrong with the list), a provider that does not
decide or embed, and one with no chat models said only "a model provider is not valid", and the reason went into the error's details a character at a
time. The constructor of an error variant no longer takes a text in place of its options: `new ConfigError.ModelProvider("…")` is a compile error,
write `{ message: "…" }`.
