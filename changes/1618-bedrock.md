---
section: Added
issue: 1618
---

**Zero-SDK AWS Bedrock drivers** (#1618): `BedrockDriver` — `Converse` and `ConverseStream`, SigV4-signed by the
workload's IAM role (`AwsAuth.iam()`, the default) or by keys (`AwsAuth.credentials(...)`), prompt-caching
`cachePoint`s, extended thinking with its signatures kept across tool turns, images, documents and video, Guardrails,
and the binary event stream guarded like an SSE stream (throttles before content retried, corrupt frames, stalls and
trickles failing the call, partial spend charged). No table of model families refuses a model or a setting at start:
Bedrock says what a model takes, its refusal a `BedrockError` of status 400; application inference profile ARNs are
served when `knownModels` lists them. Usage
counts cache reads and writes into the input, so the ledger and `@Budget` price them exactly.
`BedrockEmbeddingsDriver` speaks Titan Text Embeddings v2, Cohere Embed v3 and v4 and Amazon Nova; a text too long
fails the call as a `model.unsupported-input` of a `text` part, a failure after some texts were answered charges the
requests already billed (each by the tokens it reported, else an estimate of its own texts), and the driver sets no batch ceiling of its own (`maxBatchSize` does). `agboss check` asks for no
`AWS_ACCESS_KEY_ID` under `AwsAuth.iam()`, and `agboss describe` prints the declared auth. The keys come over the
connection's raw transport (never the model's retries or breaker); Converse follows no redirect, goes only to an
`https:` `baseUrl` (or `http:` to this machine), never to a `.` or `..` model id; a thinking budget is sent as asked. No `@aws-sdk/*` is
installed or loaded. No migration.
Each attempt is signed when it is sent (a retry, a 429's pause or a queue wait never sends an aged signature or rotated
keys), before the attempt's timeout starts; a credential outage fails over without counting against the breaker. The
signature covers exactly the headers on the wire, and the provider's fetch reads an answer no further than 64 MiB.
