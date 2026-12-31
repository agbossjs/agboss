---
section: Security
issue: 1609
---

**`agboss describe` shows an address without its login, query and fragment** (#1609): the endpoint of a model or embeddings driver and the `url` of
an `@A2AAgent` are printed as scheme, host, port and path. Keep credentials in the driver's `apiKey`, `auth` or `headers`, held by `secret(…)`; replace
one that was written into a URL and printed.
