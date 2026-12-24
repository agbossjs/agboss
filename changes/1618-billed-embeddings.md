---
section: Fixed
issue: 1618
---

**What a failed model call was billed is recorded once, under the caller that made it** (#1618, review 0.1.4): an
embeddings answer of status 200 that cannot be used — no JSON, too few vectors, another dimension — is now charged on
every embeddings driver (OpenAI-compatible, Azure, AI Studio and Vertex besides Bedrock), by the tokens it reported,
else an estimate. Calls stopped by one signal (`app.close()` interrupting several tenants' executions) no longer share
the spend one of them left on the signal's reason: each is charged its own. No migration.
