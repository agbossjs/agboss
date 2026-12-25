---
section: Fixed
issue: 886
---

**An eval case checks the tools an agent called after a pause's deadline** (#886): when a case moved the time past a
deadline, the run went on by itself and the calls of that part were in no list, so a `forbidden` tool passed and a `required` one
was "not called". The calls of every part of the case's execution are checked now.
