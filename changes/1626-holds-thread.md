---
section: Fixed
issue: 1626
---

**`agboss holds list | lift | cancel --thread <id>` selects that thread** (#1626): the option did not reach the application, so the
command listed, lifted or cancelled every held execution of the tenant (with `--all-tenants`, of every tenant).
