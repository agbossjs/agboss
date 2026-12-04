---
section: Changed
issue: 1460
---

**`agboss describe` lists the allowances of every component, and `agboss/no-component-state` honours `@AllowInProcessState`** (#1460, Decision 90): `describe` (text and `--json`, `application.allowances`) and the runtime config hash carry every `@AllowAmbientEffects` and `@AllowInProcessState` of the application — an app-level `@Observer`, `@Budget`, `@Channel`, `@ModelProvider` and the rest, not only what a step reaches through `deps`; `agboss check` stays quiet about them. The lint rule skips a class that carries `@AllowInProcessState({ reason })`: no `eslint-disable` beside the official decorator.
