---
section: Added
issue: 1619
---

**Database IAM login tokens, with no SDK** (#1619 part 1): `RdsIamAuth` (RDS and Aurora), `RedisIamAuth` (ElastiCache over AWS,
Memorystore over Google), `CloudSqlIamAuth` and `MongoIamAuth` (`MONGODB-AWS`, and `MONGODB-OIDC` over any
`DatabaseAuthProvider`) in `@agboss/core/stores`. Each is a frozen descriptor; a store package resolves its settings and asks
for a `DatabaseAuthSource` per pool, whose token every new connection reads — renewed five minutes before it ends, one exchange
for all callers, never handed out again once the server refused it, a failed exchange backed off rather than retried in a loop.
Credential requests never go through a model's retries, rate limit or breaker. The satellite stores take them in #1628.
