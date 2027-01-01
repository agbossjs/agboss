# Running on Redis

[`@agboss/redis`](https://github.com/agbossjs/redis) keeps the **coordination stores** of several
instances on one Redis (#527, #693): execution leases, the `AnyWorker` child queue and provider
rate limits. Everything else — threads, checkpoints, fenced effects, outbound calls, pauses,
records, the audit log and the kept execution ids — stays in PostgreSQL
([Running-on-PostgreSQL](Running-on-PostgreSQL)) or MongoDB. This page is the core's view: what it
provides, which layouts are safe, what it assumes of the server, and how it is proved. Every
guarantee with its assumptions is on [Guarantees](Guarantees).

## Wire it

Redis is the application's cluster storage, beside a database storage:

```ts no-check: @agboss/redis and @agboss/postgres are packages of their own repositories, not installed here
import { ClusterStorage, DatabaseStorage, secret } from "@agboss/core";
import { PostgresDriver } from "@agboss/postgres";
import { RedisDriver } from "@agboss/redis";

@DatabaseStorage({ driver: PostgresDriver({ url: secret("POSTGRES_URL") }) })
export class Database {}

@ClusterStorage({ driver: RedisDriver({ url: secret("REDIS_URL"), keyPrefix: "orders:" }) })
export class Cluster {}

// @Application({ ..., storage: { database: Database, cluster: Cluster } })
```

The driver also takes `auth: RedisIamAuth(…)` (a cloud login to ElastiCache or Memorystore instead
of a password, with a `rediss://` URL) and `timeouts.commandTimeout` (10 s by default), which bounds
every command.

`keyPrefix` (default `agboss:`) keeps two applications, or two databases, apart on one server. A
database emptied or replaced under a Redis that was not is refused (`RedisLeaseKeyConflictError`):
use a new prefix.

## The stores

| Contract | Store | On Redis |
| --- | --- | --- |
| `ExecutionLeaseRepository` | `RedisExecutionLeaseRepository` (a `ClusterExecutionLeaseRepository`, `static store = { backend: "redis" }`) | one hash per tree; each operation one Lua script; expiry by the server's `TIME` inside the script; the epoch only grows |
| `ChildExecutionQueueRepository` | `RedisChildExecutionQueueRepository` | a hash per child and sorted sets of the queued — the deepest first, then the tenant `queueFairness` serves, then the longest waiting; save, claim and complete each one script |
| `RateLimitRepository` | `RedisRateLimitRepository` | slots, sliding windows and pauses, each operation one script, on the framework's `Clock` (A10) |

Why only these: rate limits and the queue are pure coordination. The audit log is a record (it goes
into exported history), the tree store keeps undo marks (P5) and the mesh store keeps answers: they
stay with the durable rows.

## Fair sharing between tenants

The Redis child queue claims by the application's `queueFairness` ([Configuration](Configuration),
[Several instances](Several-instances#fair-claiming-between-tenants-1616)): the strategy says which
tenant is next (`TenantRoundRobin`, `TenantWeighted`, `TenantLeastInFlight`, `Fifo`), and
`maxConcurrentPerTenant` caps what one tenant runs. Roots queued by `app.enqueue` stay in the
database's root queue, so the two queues are on different backends: each claim also reads the other
queue's running counts, and claims made on both at the same moment can pass the cap for a moment. The
cap shares workers and is no limit on money: for that use a `@Budget`.

The turn of an idle tenant is kept for `RedisDriver({ fairStateRetentionSeconds })` (3600 by default,
at most 30 days). The scripts build some key names themselves, so give the Redis user the whole
`keyPrefix`: an ACL that asks for every key in `KEYS` rejects them.

## Upgrading from 0.1.3: the keys moved

There is no rolling upgrade from 0.1.3. In 0.1.4 the lease and queue keys of a prefix **without** a
`{tag}` moved from `<prefix><kind>…` to `<prefix>{<tag>}:<kind>…`, and nothing reads the old ones. The
rate-limit keys stayed. Drain the child queue, stop every 0.1.3 instance, delete the old keys **before
0.1.4 starts**, then follow [Upgrading to 0.1.4](Upgrading-to-0.1.4).

For the default prefix `agboss:` (put your own prefix in its place):

```sh
for p in 'agboss:lease:*' 'agboss:lease-marks:*' 'agboss:child:*' 'agboss:children-*'; do
  redis-cli --scan --pattern "$p" | while IFS= read -r k; do
    [ -n "$k" ] && redis-cli UNLINK "$k" >/dev/null
  done
done
```

A prefix that already has a non-empty `{tag}`, such as `{orders}:`, keeps its lease keys: delete only
`{orders}:child:*` and `{orders}:children-*`, and never run that after 0.1.4 started. Deleting old lease
keys is safe once every 0.1.3 instance is stopped: the database's lease row is the authority.

## Redis leases and a durable fenced write

A fenced effect or an outbound call refuses a holder whose lease was just taken over — even when
the zombie reaches the write first — by reading the lease in the write's own transaction, under its
lock ([ADR-0026](ADR-0026-Fenced-effects-check-the-lease-in-the-same-transaction), A2). A Redis key
cannot be in a PostgreSQL or MongoDB transaction, so a lease under `@ClusterStorage` is split:

- **Redis decides liveness**: who holds a tree's lease and until when.
- **The database's lease row is the authority** for the token, the cancel and stop marks, the
  external pause and the fence. The fencing stores check that row in their own transaction.

The database row is written first and Redis acknowledges after. Every read of a mark is the row's.
So a flushed or old Redis hides no mark and cannot make a stale token write; a counter that stays
behind the row fails the take with `StoreError.ClusterLeaseBehind`. A cluster that loses data is still
outside the guarantees (A17 below).

Redis has no fenced-effect or outbound-call store. A store of one of these two on another backend
than the database's lease store fails assembly with `[application.store-backend-mismatch]`.

**Nothing of an ended tree is swept with Redis leases** (#1689). The leases are the cluster's, so the
database's lease mirror, fence rows and execution ids stay for good (the store declares that:
`keepsFenceRows`): plan for one small row of each per execution tree. An erasure works as everywhere.

## What it assumes of the server

`RedisConnection` refuses to start, naming each setting found short, unless the server:

- keeps every acknowledged write — `appendonly yes`, `appendfsync always`, `no-appendfsync-on-rewrite
  no` — and never evicts a key — `maxmemory-policy noeviction` (an evicted lease key starts its epoch
  at 1 again): `RedisDurabilityError`, unless `redisDurabilityOptOut: "acknowledged-writes-may-be-lost"`
  accepts the loss;
- is a primary, not a replica, and not a cluster: `RedisDeploymentError`, no opt-out.

A refused `CONFIG GET` or `INFO` is refused too. **One durable primary, no automatic failover**
([Guarantees](Guarantees) A17): Redis replicates asynchronously, so a promoted replica may lack an
epoch the primary acknowledged and grant it again — two holders of one token. `WAIT` does not close
it (a write whose `WAIT` timed out is still applied, and a failover may promote a replica that
missed it). A Sentinel cannot be seen from the client; running none is the operator's part. After a
manual failover every instance is stopped before the promoted server serves leases.

Lease keys are never deleted or expired (the epoch must only grow): about 150 bytes per tree, for
good — size `maxmemory` for it; a full server refuses writes, and the core hands the tree over.

## How the stores are proved

- `storeConformance` on the three stores (`tests/contracts/store-conformance.test.ts`): the lease,
  queue and rate-limit contracts, the store set, and the interleaving explorer on the lease store
  alone (#694: every schedule of two instances 8 steps deep, 200 seeded walks of three, the second
  clock ± lease/2, ± lease, ± 10 × lease, both #520 races).
- It bites (`tests/contracts/sabotage.test.ts`): leases decided on the caller's clock fail the
  explorer's `one-live-holder`; a take made of a read and then a write fails the lease contract's three
  take races (#695).
- The fault suite (`tests/faults/`): its scenarios and sabotages (#831) with the Redis queue and rate limits beside the
  core's SQLite fencing set, `children-once` and `linearizable` included — it found #699.
- A real crash (`tests/crash/`): `docker kill -s KILL` on the server. With the required settings
  every acknowledged epoch survives and the next take continues from it; with the append-only file
  off (opted out) the crash loses epochs and the next take grants one again.
- The layout (`tests/layout/`): Redis's cluster storage beside a database assembles, and the execution
  ids are kept in the database's lease store.
- The server's own clock (`tests/integration/`): a store clock decades off changes no expiry.
