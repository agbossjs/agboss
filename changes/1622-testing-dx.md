---
section: Added
issue: 1622
---

**Testing DX: selective VCR updates, readable cassette diffs, parallel-branch matching and a public `$0` `ChannelSimulator`** (#1622).
`VcrMode.UpdateMissing` (`AGBOSS_VCR_MODE=update-missing`) replays what is recorded, keeps every recording a run does not visit
(safe under `vitest -t`) and records only the missing requests; `vcr: { targets }` / `AGBOSS_VCR_TARGETS` re-record named
components alone (`[vcr.unknown-target]`, `[vcr.targets-with-replay]`); both are refused under `CI` like any recording.
A cassette is written in a canonical order, so parallel branches change no byte of it; new interactions keep an optional
`requestSummary` (cassette version stays 2) and `CassetteMissingError` / `StaleCassetteError` carry `cassetteDiff` and print the
closest recording's differences. `testWith(App, { simulateChannels })` and `ChannelSimulator.for(Target)` run the application's
`@Channel` classes in memory — their metadata, none of their `deps` — behind the new `channelSimulator` fixture: cards, `decide`,
`reply`, `reassign`, `setTimeout`, `advanceToReminder`, `advancePastDeadline`, `enqueuePoll`.
