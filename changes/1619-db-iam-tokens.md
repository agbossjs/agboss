---
section: Added
issue: 1619
---

**Database IAM login tokens, with no SDK** (#1619 part 1): `RdsIamAuth` (RDS and Aurora), `RedisIamAuth` (ElastiCache over AWS,
Memorystore over Google), `CloudSqlIamAuth` and `MongoIamAuth` (`mechanism: "aws-iam"`, and `"oidc"` over any
`DatabaseTokenProvider`) in `@agboss/core/stores`. Each is a frozen descriptor; a store package resolves its settings and asks
for a `DatabaseAuthSource` per pool, whose token every new connection reads — renewed five minutes before it ends, one exchange
for all callers, a token the server refused leaves the cache (the next mint within the same second may sign the same bytes), a failed exchange
backed off rather than retried in a loop. Every source says how long its token still lives (`remainingMs()`), by the `clock` it is given or the system's; `RedisIamAuth` signs ElastiCache
Serverless (`serverless: true`).
Credential requests never go through a model's retries, rate limit or breaker. The satellite stores take them in #1628.
