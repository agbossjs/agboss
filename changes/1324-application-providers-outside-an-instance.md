---
section: Fixed
issue: 1324
---

**`agboss check`, `agboss describe` and `agboss rag index` see what the `@Application` lists** (#1324): a token bound in `@Application({ providers })` or `services` (a connector's `provide(SETTINGS, …)`) was `[di.unregistered-token]` there, while `createApp` and `agboss run` accepted it, so the index of a knowledge base was never built and the run answered without its documents. Those commands now build a workflow's components from the modules its dependency graph was checked against; no store the application lists is opened. A component that reads `Clock` there gets the application's clock, or the built-in one, where it was an object with no `now()`. The variables a class given for a token (`provide(TOKEN, Class)`) reads through its `deps: [env]` are among those the application names. No migration.
