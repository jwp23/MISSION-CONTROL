# Session Index

How MISSION-CONTROL stores parsed sessions and serves them to the dashboard.
The decision and rejected alternatives are in ADR-004. Where sessions come
from is in `multi-machine-sources.md`.

## Intent

The dashboard opens quickly and stays light as history grows. Joe uses the
session table to find sessions to resume and to see which models a session
used and what it cost, so every session stays individually findable. Automated
agent sessions are the bulk of the history and are not hidden or rolled up.

**Goals**, on Joe's Linux machine with the 2026-12-31 data (27,916 files, 7.5 GB):

| Measure | Before | Target |
|---|---|---|
| Browser tab, table open, first page | 3.2 GB | under 300 MB |
| Opening the table | 4.7 s | under 0.5 s |
| Bead counts, when they must be gathered | 6.2 s | under 2.5 s |
| Bead counts, less than 60 s old | under 0.3 s | under 0.3 s |
| Restart, no transcripts changed | 31 s | under 2 s |
| First build of the index | 31 s | under 12 s |
| Server memory (RSS) after a restart with a built index | 740 MB to 1.5 GB | under 300 MB |
| Other API requests | 0.1–0.3 s | no slower than 0.3 s |

**Non-goals:** syncing the index, WIP marks or edited summaries between
machines; live updates while the page is open; keeping sessions whose
transcripts have been deleted.

**Must not happen:** a total that differs from the in-memory version for the
same transcripts; a WIP mark or edited summary lost because the index was
deleted; a stale number that only deleting the index would fix.

## Approaches

- **A. Memory only, parsed on several threads.** Smallest change; restart time
  and memory still grow with history.
- **B. Memory plus a saved cache file.** Quick restarts; memory still grows,
  and the whole file is rewritten on every change.
- **C. SQLite index.** Largest change; neither restart time nor memory grows
  much with history. **Joe picked C**, with paging and bead counts shipped first.

## Delivery

1. **Paging and bead counts**, on the in-memory cache. Useful on its own.
2. **The index**, behind the same API. The frontend does not change again.

## Session table

`GET /api/sessions` replaces `/api/sessions/all` and `/api/search`, which are
removed with no compatibility shim.

| Parameter | Meaning |
|---|---|
| `project`, `machine`, `from`, `to`, `tz` | Scope, as on every other route |
| `q` | Case-insensitive text match on displayed summary, session name, session id or the session's `history.jsonl` text |
| `status` | `wip` returns only sessions marked WIP |
| `sort`, `dir` | A sortable column's field name; `asc` or `desc`. Default `firstTimestamp`, `desc` |
| `offset`, `limit` | Default 0 and 100; `limit` is capped at 500 |

It returns `{ total, rows }`, where `total` counts all matches and rows have
the shape of `sessionRow`. An unknown `sort`, `dir` or `status`, or an invalid
`offset` or `limit`, returns 400. Ties break on session id so pages never
overlap. Text sorts case-insensitively; missing values sort lowest.

Behaviour kept from before: a search covers every project even when one is
selected, and includes sessions known only from `history.jsonl`. These have no
transcript, so they show no cost and no LAUNCH button. They appear only when
`q` is given and no transcript has that id. The displayed summary is still the
history text when that is longer than the transcript's own summary.

Behaviour that changes:

- Search results are no longer cut off at 50, and match the edited summary
  when there is one, since that is what the table shows.
- LAUNCH always uses the row's own project folder. Before, a search result
  from another project was launched in the selected project's folder.
- History-only results are left out when `project`, `machine` or `status` is
  set, since none is known for them.
- `/api/wip` entries gain `projectKey` and `machine`, so the sidebar shows
  WIP counts for every project instead of only the selected one. Like the
  session counts beside them, they follow the selected machine and ignore the
  time range. The WIP total in the top bar covers all machines, as before.
- Marking a session WIP, or clearing the mark, keeps its edited summary.
  Before, either one erased it.

The frontend requests rows only while the table is shown. It asks for 100, and
the next 100 as the end of the list nears. Changing scope, search, filter or
sort starts again from the first page, and late responses for the previous
query are discarded. Status and summary edits update the loaded row in place.
Rows already loaded stay in the page, at roughly 130 KB of browser memory each;
sorting and search make very deep scrolling unnecessary.

## Bead counts

- `bd export` runs for at most four projects at once, and at most once at a
  time per project, however many requests are waiting.
- Counts younger than 60 s are served as they are. Otherwise the request waits
  for new ones; the server never sends counts it knows are out of date.
- Until the counts for the current project and date range arrive, the page
  shows a loading mark in place of every bead number, including $/Bead, in the
  top bar and the rollup. Counts for a previous selection are never left on
  screen. The rest of the page does not wait. If the request fails, the mark
  gives way to `—`, not to zero.
- The mark appears only where beads exist: `/api/projects` rows gain `hasBeads`,
  true when the project's folder has a `.beads` directory. Elsewhere no bead
  numbers show, as before.
- A project whose export reports that it has no beads database is skipped. Any
  other failed export is retried after 5 s; until one succeeds, the response
  carries `failed`, the names of the projects concerned, and the page shows `—`
  with those names in the tooltip rather than a total that leaves them out.
- `/api/stats` gains `localMachine`. The page takes it from there instead of
  from the bead response, so LAUNCH buttons do not wait for bead counts.
- `/api/beads` never scans transcripts. It answers from the last completed
  refresh (see "Refreshing"), and waits for a running one only when the index
  has never been built. A refresh therefore also runs at server start.

## The index

`server/session-index.js` owns the database. The file is `session-index.db` in
the repository root, beside `session-state.json`, readable only by its owner,
in WAL mode with a busy timeout. It and the files SQLite keeps beside it are
gitignored. Tests use a temporary file or `:memory:`.

### What is stored

- **Files:** path, source, modified time, size, parent session if it is a
  subagent, and what the parser found: session id, name, folder, first and
  last timestamps, summary, user message count, duration.
- **Messages:** one row per file and message: message key, model, timestamp,
  tool call count, synthetic flag, and raw token counts including the one-hour
  cache write count, plus the calculated cost. A message without an id gets a
  key unique to its file and position, which no message with an id can have. No
  message text is stored.
- **Sessions:** one row per session as the dashboard shows it, with totals and
  per-model totals split between main session and subagents.
- **History:** session id, text and date from each `history.jsonl`.
- **Fingerprints** of the parsing code and of the prices in use.

Files and messages are the parsed facts. Sessions are derived from them. Time
saved is calculated when read, so changing the multiplier takes effect at once.

### Refreshing

A refresh runs at server start and on `/api/projects`. Requests that need a
refresh while one is running share it.

1. List every transcript in every source with its modified time and size.
2. Parse new or changed files on worker threads. The size and time recorded
   are the ones read before parsing, so a file written to meanwhile is picked
   up next time. Files are parsed whole.
3. Remove files that no longer exist or whose source is gone.
4. Rebuild the affected sessions.

Only the main thread writes to the database, in short batches. Stored files
and derived sessions commit so that a crash can leave work to redo but never a
file marked current whose sessions are out of date. Requests other than
`/api/projects` answer from the last completed refresh; before the first ever
build finishes, they wait for it. Small refreshes parse on the main thread,
except when they hold a file that made a worker die since the server started.

A transcript that fails to parse is logged and skipped, and retried when it
changes. One that cannot be opened or read is logged, keeps what was known of
it, and is retried at every refresh. One that is gone by the time it is listed,
or is a link to nothing, is left out. A link to itself, or a file where a folder
belongs, is logged and left out. Subagent files whose main session file is
missing are not counted.

A file or folder that may not be read, for lack of permission, does not stop a
refresh, at any level from the mirror and its config down to one transcript. It
is logged, what the index holds of it stays, and everything else is refreshed.
Where a folder may not be entered, that folder is the one named. `/api/unreadable`
gives the paths the last refresh met, including a `history.jsonl` that did not
change and the folder of
running sessions, and the page shows them in a snackbar. Dismissing it lasts until the page
is loaded again. A transcript that did not change is not opened, so it is not
named; its session is up to date.

A `history.jsonl` that cannot be examined, or that changed and cannot be read, is
logged, keeps the rows already stored for its machine, and is retried at every
refresh. The rest of the refresh goes on. One that is gone takes its rows with
it.

No transcript can stop a refresh by what it holds. A token count or duration
that is not a plausible number counts as 0, and a time outside 2000 to 2099 as
missing. Totals of a session stop at 2^53 - 1, the largest integer that can be
read back. A transcript with values the tables refuse counts as one that fails
to parse, and nothing of it is stored. Errors of the database itself, such as a
lock or a full disk, still fail the refresh.

### Counting each message once

The rules are those of the in-memory version:

1. Within a session, a message counts once: in the main transcript if it is
   there, otherwise in the most recently modified subagent file that holds it.
2. When machines hold the same session id, the local machine wins, then the
   machine with the newest session, then the first by name. Within one machine
   the copy with the latest activity wins.
3. When several sessions hold the same message, the one that started first
   counts it; ties go to the one that ended first, then the lowest session id.
4. These apply before any project, machine or date filter.

A refresh rebuilds the sessions whose files changed, plus every session that
shares a message or session id with them, before or after the change. If the
order of machines changes, all sessions are rebuilt. The result must equal a
build from scratch.

### Staying correct

| Change | Response |
|---|---|
| Transcript added, changed or deleted | Refresh, as above |
| Parsing, counting, project naming or table layout code | Rebuild from scratch |
| Price history or `pricing` in `config.json` | Recalculate costs from stored token counts; no parsing |
| `history.jsonl` or Cowork metadata | Re-read when its modified time or size changes |
| Local machine name | Rebuild sessions from stored files |
| Index missing, damaged or unreadable | Log one line, delete it, rebuild |
| Index file cannot be created | Log one line and keep the index in memory until the next restart |

The code fingerprint is a hash of the source files involved, so nobody has to
remember to raise a version number. The price fingerprint is checked on every
refresh.

### Queries

Every route answers from the index, with response shapes unchanged. Sorting,
filtering and paging happen in SQL with bound parameters; `sort` is looked up
in a fixed list. WIP marks and edited summaries are read from
`session-state.json` and made visible to queries without being stored in the
index file. No route keeps all sessions in memory between requests.

`npm run reconcile` keeps working and does not need or change the index file.

## Testing

- Existing scanner, scope and counting tests keep their cases, moved to the
  index where the code they cover moves.
- API tests run the real server for paging, sorting, search, WIP and errors.
- Index tests: each row of the table above, a subagent repeat, a resumed
  session, the same session on two machines, and an interrupted refresh.
- After any sequence of changes, a refreshed index equals one built from scratch.
- Before the in-memory path is removed, a comparison over the real mirror shows
  every session's tokens, turns, tool calls and duration equal, and costs equal
  to within rounding.
- The goals table is measured on the real mirror. Browser checks run headless
  at fixed viewports.

## Left to the builder

Table layout and SQL indexes, batch sizes, worker count (up to eight), how
daily and monthly totals are split between SQL and JavaScript, how overrides
reach the queries, and how the frontend detects the end of the list.
