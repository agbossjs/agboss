---
section: Added
issue: 1467
---

**`agboss signers reset` starts a repository over with a fresh trust root** (#1467): `agboss signers reset --key <path> [--id <name>] [--yes] [--signers <file>] [--ledger <file>] [--json]` replaces `signers.jsonl` with a fresh `genesis` record, clears `eval/approvals.jsonl`, re-signs an existing `gates.yaml` so `gate check` stays green, overwrites the local pin and prints the new `AGBOSS_SIGNERS_ROOT` and `AGBOSS_SIGNERS_CHECKPOINT` for CI. Refuses without a human touch when hardware keys are required (`usage.human-touch-required`, exit 2) and requires `--yes` when `signers.jsonl` or `eval/approvals.jsonl` already exists (`usage.confirmation-required`, exit 2).
