---
section: Security
issue: 1609
---

**`agboss mcp-cli` confines the file of a `<name>=<file>` option to the server's folder** (#1609), like every other path
option: a file outside the folder is refused. Upgrade; keep such files inside the server's folder.
