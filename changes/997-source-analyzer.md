---
section: Added
issue: 997
---

**One source analysis for every static check that reads a project's code** (#997, wave 1a): `@agboss/cli` opens a project's TypeScript as one program and tells the project's components (a class decorated from `@agboss/core`, by its import, not its spelling), the import graph (a project file, the framework, a Node built-in or a package; a static, type-only, re-exported, dynamic or required import; the transitive closure over the project's own files), the closure of a declaration (the top-level declarations of the project it refers to, through aliases and barrels, with a whole-module fallback), a normalized form of source without trivia, and the ambient names code uses (`fetch`, `process`). The effect check (#1459), the statelessness check (#1460), the component source digest (#1466) and the build manifests (#863, #1461) are built on it. `@agboss/core/internal` exports `COMPONENT_DECORATORS`. Internal: no public name and no migration; the test-presence gate of #997 comes later.
