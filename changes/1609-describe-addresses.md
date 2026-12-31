---
section: Security
issue: 1609
---

**`agboss describe` shows an address without its login, query and fragment** (#1609): the endpoint of an Azure OpenAI driver (chat or embeddings) and
the `url` of an `@A2AAgent` are printed as scheme, host, port and path. So is the endpoint in the `describes` line of every other model and embeddings
driver, which `describe` does not print. Keep credentials in the driver's `apiKey`, `auth` or `headers`, held by `secret(…)`; replace one that was
written into a URL and printed. The build manifest's `runtimeConfigHash` changes for an application with a driver whose address has a login, a query, a fragment or a bare
trailing slash: run `agboss build` again.
