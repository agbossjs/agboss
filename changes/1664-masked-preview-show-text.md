---
section: Added
issue: 1664
---

**Masked anomaly previews (`showText=true` / `--show-text`) and Playbook 7 experiment rollout** (#1664):
anomaly samples now store a bounded PII-masked input/output preview (sealed with AES-256-GCM under
`piiSecret` via `PiiKeyPurpose.AnomalyPreviewSeal` and AAD `${tenantId}:${executionId}:anomaly` when
configured, `null` when `anomalyReservoirPerBucket` is `0`). `ReflectionService.getSample`,
`GET /control/v1/reflections/samples/:executionId?showText=true`, and
`agboss reflect sample <executionId> --show-text` omit the preview by default and wrap it inside
`{ untrusted: true, origin: "production-trace", executionId, preview }` only when requested (#1030).
`agboss-evolve` Playbook 7 now documents the Stage-2/3 `agboss experiments` rollout (`create`, `gate`,
`step`, `reweight`, `promote`, `abort`, `close`).
