---
section: Fixed
issue: 997
---

**The component source text of the shared analyzer now follows behaviour, not formatting** (#997, fix round; decisions 50 and 80 of #1453): the closure text carries the module and imported name of every package, framework and Node built-in import (`got` → `ky` changes it), the top-level code of every file the closure touches (`CFG.rate = 2;`, `A.prototype.run = …`, `register(A);`), bare `import "./setup.js"` and `require("./helper.js")` (a computed one marks the closure incomplete), and the top-level code of the barrels a reference passes through. It no longer depends on file paths or the order of helpers (canonical order from the root; moving a helper to another file changes nothing), nor on optional semicolons, trailing commas, redundant parentheses, or anything only the type checker reads (`import type`, interfaces, type aliases, annotations, `as`, `satisfies`, generic arguments). Internal: no public name and no migration.
