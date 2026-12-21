---
section: Added
issue: 1618
---

**One zero-SDK cloud auth foundation: `AwsAuth`, `AzureAuth` and `GcpAuth`** (#1618): plain frozen descriptors,
exported from `@agboss/core/models` and `@agboss/core`, of how a cloud driver authenticates — `AwsAuth.iam()` (the
workload's role: environment keys, EKS Pod Identity, IRSA, the ECS task role, EC2's IMDSv2, then an optional signed
`AssumeRole`) or `AwsAuth.credentials(...)`; `AzureAuth.apiKey(...)` or `AzureAuth.entraId()` (a service principal,
AKS Workload Identity or a managed identity); `GcpAuth.serviceAccount(...)` or `GcpAuth.workloadIdentity()`. Under
them, loaded only when a call is made: SigV4 (header and presigned URL, checked against AWS's published test
vectors), credential and token renewal behind the keys in hand (single flight, a failed exchange backed off), on a
`fetch` of their own — no model retry or breaker, no redirect, `metadataTimeout` and `exchangeTimeout` settings —,
header-bound secrets checked when read, token files read only when regular, metadata addresses refused unless they
are the identity agent's own, and the binary `application/vnd.amazon.eventstream` guarded like a server-sent stream —
corrupt frames, throttles before content, stalls and trickles. No `@aws-sdk/*`, `@azure/*` or Google SDK is installed
or loaded. No migration.
A credential service's outage (no answer in time, the network, a 408, 429 or 5xx) fails over to the provider's
fallback; a renewal storm is prevented (renewals at least min(half a life, a minute) apart, a value expired on
arrival refused and backed off); credential answers are read within 1 MiB.
