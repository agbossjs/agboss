---
section: Added
issue: 862
---

**`module.runArbiter(arbiter, target, answer, options?)` and `app.runArbiter(...)`** (#862, decision 88): one `@Arbiter` of a `testModule` / test app on one answer of the node it arbitrates → `UnitRun<boolean>`, through the same check a launch's quorum uses (a code arbiter that throws, or a model that does not answer, is a `StepError.Arbiter`). `TenantOperation.RunArbiter` joins the tenant gate. The eval path no longer needs the `vitest` peer: `testing/mocks.ts` loads it lazily, so `agboss eval run` works in a project with another test runner (a `mockService` there is a `TestSetupError` naming the missing peer).
