---
section: Changed
issue: 831
---

**`testWith(App, { instances: [...] })`: `instances[i]` is `apps[i]`'s, whichever instance starts first** (#831). The
entries (`role`, `clockSkew`, `meterProvider`) were handed out in the order the instances started, so a test that called
`apps[1]` first gave it the role of `apps[0]`. `recoverApp()` starts `apps[0]` again with `instances[0]`; it took the
entry of the next instance not started yet, or none. A test that relied on the order of the starts lists its entries in
the order of `apps`. Instance ids are still given in the order the instances start.
