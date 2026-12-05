---
section: Breaking
issue: 1465
---

**`agboss_config_versions`, `rememberConfig` and `configSnapshots` are gone** (#1465 part 2, clean slate, decision 33): the build store replaces them. `agboss_builds` keeps each workflow's `(version, configHash)` (`workflow_configs`), and `BuildStore.registerBuild` takes `workflowConfigs` and answers `drift` — the workflows whose version another build of the application registered with another config hash — which is where the warning "config … changed without a version bump" in `app.warnings` and the start log now comes from. `ExecutionRecordRepository.rememberConfig` and `configSnapshots`, `ConfigStore` and `ConfigSnapshot` are removed (`OriginalsStore` keeps `recentOriginals`); a store of your own, and PostgreSQL, MongoDB and Redis, drop them and implement `workflowConfigs` / `drift` on the build store. A workflow started on its own (no application) registers no build and no longer warns. 0.1.1 data is not migrated. For the Upgrade Guide. New public names: `BuildDrift`, `BuildWorkflowConfig`; `BuildRegistration` gains the required `workflowConfigs`, `RegisteredBuild` the `drift`.
