---
section: Added
issue: 1460
---

**`agboss check` reports state a component keeps between calls** (#1460): an instance field written or changed in place (`this.seen.add(id)`, `this.n++`) outside the constructor and the lifecycle hooks (`[state.instance-field]`), a static field that is not `readonly` (`[state.static-field]`), and a module-level `let`, or a module-level `Map`, `Set`, array or object changed in place, by the component or by any in-project code it reaches, a helper module included (`[state.module-binding]`). Each problem names the field and why another instance would not have it. The check reads the source (the analysis of #997), so a project that does not run ESLint gets the same verdict; `agboss/no-component-state` stays for the editor. A new check named `statelessness` appears in `agboss check --json`'s `checks`. A component that keeps a deliberate in-process memo cannot yet be marked; the marked way around is pending its design. No migration.
