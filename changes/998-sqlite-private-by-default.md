---
section: Security
issue: 998
---

**An application's SQLite file is private by default** (#998): `SqliteDriver` creates the folders of the database path with mode `0700` and a new database file with `0600` (`O_CREAT|O_EXCL|O_NOFOLLOW`, before SQLite opens it; its `-wal`, `-shm` and `-journal` follow the mode of the main file), so execution state is no longer readable by every local user under umask `022`. A file that already exists is not touched; `:memory:` is unchanged.
