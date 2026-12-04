---
section: Breaking
issue: 999
---

**The skills sync reads one manifest format and no longer moves a 0.1.x folder** (#999, #1453 decision 24): the move of a real `.claude/skills/agboss/` into `.agents/skills/agboss/` is gone (`[skills.moved]` and `result.skills[].moved` with it); a `.claude/skills/agboss/` folder is the project's own and is `[skills.link-blocked]`. A `.agboss-skills.json` without `revision` or `files` (an older one, or a broken one) is not read: `agboss skills status` shows its folder as `needs-sync`, and `agboss skills sync` or `agboss check --sync-only` rewrites it (reported as `updated`); an install without hashes is no longer kept (`[skills.unverified]` is gone). `agboss skills status|sync` outside an AGBoss project is exit `2` with the code `usage.not-in-project` (it was `skills.no-project`). Migration: move `.claude/skills/agboss/` to `.agents/skills/agboss/` by hand, or delete it and run `npx agboss skills sync`.
