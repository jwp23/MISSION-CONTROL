# ADR-004: A disposable SQLite index of parsed sessions

**Date:** 2026-12-31
**Status:** Accepted

Supersedes ADR-002's rejection of a consolidated index. The rest of ADR-002 stands.

## Context

MISSION-CONTROL parses every transcript into memory on the first page load
after a restart and keeps the result there. ADR-002 rejected an index because a full parse took 5.6 s for
3,205 files (1.5 GB). Measured on 2026-12-31 on Joe's Linux machine:

- The mirror holds 27,916 files (7.5 GB). A full parse takes 31 s on one
  thread; a rough test took 6.7 s on eight. Every restart pays it again.
- The server peaks at 1.5 GB RSS. On a subset of the data, 62 of 75 MB of
  heap was the per-message ledger that stops copied messages being counted twice.
- Reading the size and date of every file takes 33 ms, so finding what
  changed is cheap. 290 files had changed in the previous 24 hours.
- The browser tab reaches 3.2 GB when the session table draws all 24,507 rows.
  An index alone does not fix that; paging does.

## Decision

Store parsed sessions in a local SQLite database, using Node's built-in
`node:sqlite`. Transcripts remain the source of truth. The index is a cache:
each machine builds its own, it is never synced, and deleting it loses nothing
but the time to rebuild it. Data that cannot be rebuilt from transcripts (WIP
marks, edited summaries, price history) stays in its existing files.

Only new and changed transcripts are parsed. A change to the parsing code
rebuilds the index; a price change recalculates costs from stored token counts.

Paging the session table and speeding up bead counts ship first, on the
existing in-memory cache, because they fix the largest memory use and the
slowest request.

## Trade-offs

- SQLite over memory only with worker threads: restart time and memory stop
  growing with total history. Cost: storage and queries are rewritten, and the
  index can go stale if a reason to refresh is missed.
- SQLite over one saved cache file: a file must be rewritten whole on every
  change and still be loaded whole into memory.
- `node:sqlite` over an npm package: no new dependency or native build. It is
  a release candidate rather than stable, and was experimental before Node
  24.15, so the minimum Node version rises from 24.0 to 24.15.
- One index per machine over a shared one: syncing a live SQLite file can
  corrupt it. Cost: each machine does its own first build.
