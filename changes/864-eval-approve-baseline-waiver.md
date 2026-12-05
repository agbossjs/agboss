---
section: Added
issue: 864
---

**`agboss eval approve --baseline <suite> --until <ISO date> --reason <text> --key <path>`** (#864, #1466, spec decision 101): signs a time-boxed waiver of a suite's baseline. Nobody can write an SSHSIG by hand, so the command reads the baseline, records the metrics of its anchor as they stand (`preLooseningMetric`: cost, tokens, latency, retry rate, pass rate; `--tier core|full`, default full) and signs a `ChangeKind.Waiver` for `baseline:<suite>` that expires at `--until` (a waiver with no future expiry is refused). A newer waiver replaces the one before. The records of `baseline:<suite>` are waivers, not surfaces: they are never reported as orphaned. `ItemToSign` carries `preLooseningMetric` and `expiresAt`.
