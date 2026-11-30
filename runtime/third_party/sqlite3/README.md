# SQLite 3.53.2 amalgamation

`sqlite3.c` and `sqlite3.h` as published by the SQLite project (public domain, https://sqlite.org/copyright.html),
unchanged. Step 43: spm_rt's production logger writes `production.db` with it (src/feat/plog.c).

Compiled as its own static library (CMakeLists.txt `sqlite3`) with:
SQLITE_THREADSAFE=1, SQLITE_DQS=0, SQLITE_OMIT_LOAD_EXTENSION, SQLITE_DEFAULT_MEMSTATUS=0,
SQLITE_DEFAULT_WAL_SYNCHRONOUS=1 — no warnings-as-errors on code we do not own.
