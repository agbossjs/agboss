---
section: Added
issue: 1623
---

**A `$0` path fuzzer of the compiled graph: `fuzzWorkflowPaths` and `generateDtoValues`** (#1623). `@agboss/core/testing`
explores every workflow's compiled graph on the real runtime with no model and no service mock — each path a fresh in-memory
environment whose agents, routers and actions answer with seeded `@Dto` values, steered to an edge no path took yet (a
`.toOneOf` branch, a route, an `.onError` side path, a join's error, a `forEachItem` past `maxItems`) — and checks each path's
undo actions: newest first (`fuzz.compensation-order-violated`), each `Compensated`, nothing left open
(`fuzz.dangling-compensation`); a rejected run is `fuzz.unexpected-runtime-error`, an edge no path took `fuzz.uncovered-edges`
with the counts the bounded search explored. A violation throws `GraphFuzzError` naming the seed and the path; the report
(`GraphFuzzReport`) is plain JSON. `generateDtoValues(Dto, { seed })` gives the nominal value, one per boundary of each field
and seeded mixes, each passing the DTO's `validate()` and `@Validate` checks (`DtoFuzzError`, `[fuzz.dto-unsatisfiable]`,
otherwise). `realComponents` runs a code router's or an action's own code on the values. Seeded (`AGBOSS_FUZZ_SEED`,
`DEFAULT_FUZZ_SEED`), no new dependency.
