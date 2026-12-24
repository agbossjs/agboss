---
section: Changed
issue: 1618
---

**`VertexGeminiDriver` and `VertexGeminiEmbeddingsDriver` take `auth: GcpAuth`** (#1618): `GcpAuth.workloadIdentity()`
(the metadata server's identity on GKE and Compute Engine) or `GcpAuth.serviceAccount(secret("…"), { tokenUrl?, scopes?,
exchangeTimeout? })`, with the `scopes` (default `cloud-platform`), `metadataTimeout` and `exchangeTimeout` of the
descriptor. `credentials` and `tokenUrl` of 0.1.3 keep working as the shorthand of
`GcpAuth.serviceAccount(credentials, { tokenUrl })`; `auth` together with either of them, or a `tokenUrl` with no
`credentials`, is a configuration error.
**Behaviour change:** a Vertex driver given neither `auth` nor `credentials` now signs in with
`GcpAuth.workloadIdentity()` (parity with `BedrockDriver`, which defaults to `AwsAuth.iam()`) instead of failing for a
missing key.
**Fixed:** the token requests of a Vertex driver (the service account's exchange and the metadata server's token) went
through the model's own resilient `fetch`, so a token endpoint's 5xx or 429 took a rate-limit slot, was retried by the
model's policy and counted toward its circuit breaker. They now run on a transport of their own, bounded by
`exchangeTimeout` / `metadataTimeout` on the runtime clock; their failure is an outage of the credential service, never
the model's. Migration: none; a token endpoint's error text now reads `GCP credentials: …`.
