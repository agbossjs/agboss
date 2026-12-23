---
section: Added
issue: 1614
---

**Execution roles and a durable root queue** (#1614, ADR-0045): `createApp(App, { role })` takes `ExecutionRole.All` (the default), `Ingress`,
`Api` or `Worker`; `app.role` reads it. An `Ingress` instance runs no loop, holds no lease and writes no liveness row (`app.execute`,
`app.resume` and `app.unpause` throw `ExecutionError.RoleForbidden`); an `Api` instance serves foreground calls without the background
claims, sweeps and timers; `Worker` and `All` also claim queued roots. `app.enqueue(Start, input, options)` accepts a root into the new
`RootExecutionQueueRepository` (`@DatabaseStorage`; in-memory and SQLite built in, SQLite stamp 109) and answers at once, with an optional
`idempotencyKey` (a replay answers the first root's ids and its current status; another input is `IdempotencyError.KeyConflict`);
`app.enqueueResume(request)` records a pause's answer for a worker; `app.cancel` and `app.eraseData` handle queued roots.
`a2aHttpListener` on an `Ingress` instance queues its tasks (and refuses `A2AReply.Message` skills when it is created). New metrics
`agboss.cluster.roots.queued` and `agboss.cluster.roots.oldest_queued.age`; new commands `agboss run --enqueue` and
`agboss dev --role <all|ingress|api|worker>`. A store of your own implements `RootExecutionQueueRepository` and
`ExecutionRecordRepository.appendIfRunAbsent` (the contract suites are in `@agboss/core/testing/contracts`). No migration for an
application that sets no role.

Also in a store of your own (review 0.1.4): `BuildStore.forgetExecutionBuilds(trees)` is a required member of `records.builds` (it removes the build
identity of ended trees), and `BuildBeat.isWorker` must be stored: `liveBuilds` counts only the instances whose role runs workers, so an `Api` or
`Ingress` instance is not a live worker build.
