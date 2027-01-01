# Changelog

Purpose: Running log of all notable changes, features, and workflow updates.

> Format based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
> adhering to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [Unreleased]

### Changed

- Sessions are kept in `session-index.db`, a SQLite index that is rebuilt when deleted, instead of in memory (ADR-004). A restart reads only new and changed transcripts. Needs Node.js 24.15 or later.
- **BREAKING:** `/api/sessions/all` and `/api/search` are replaced by `GET /api/sessions`, which sorts, searches, filters and pages on the server. The session table loads 100 rows at a time; search is no longer cut off at 50 results.
- Bead counts are gathered for four projects at once, with a loading mark until they arrive; a failed export shows `—` with the project's name instead of a short total. Sessions are scanned at server start.
- WIP counts in the sidebar cover every project.
- The unused `chokidar` dependency is removed.
- `PUT /api/config` answers 400 to a `timeSaved` without a `multiplier` above 0. `PUT /api/sessions/:id/status` answers 400 when the status is missing, as in an empty body, which used to clear the mark; only an explicit `null` clears it.
- `config.json` is saved by replacing it, so a save that fails part way leaves it whole. A symlink and the file's mode are kept. The folder the file is in must be writable: a writable `config.json` in a read-only folder can no longer be saved.
- The dashboard's scripts and stylesheets are split into files named for what they hold; `CLAUDE.md` lists where things live.
- The server transpiles the dashboard's JSX with esbuild instead of Babel in the browser (ADR-005). Run `npm install` after pulling.
- **BREAKING:** `scanPath` is removed from `config.json`. Projects are discovered from session transcripts, not by scanning a directory; every session under `~/.claude/projects` now counts, including worktrees and sessions outside the old `scanPath`. Totals will rise on upgrade. A leftover `scanPath` key is ignored.

### Added

- A dismissable notice names the paths the server has no permission to read. Their sessions stay as last read, and everything else is refreshed.
- Multi-machine sessions via the agent-downlink mirror: machine picker, Machine column, By Machine rollup, `$/Bead (this machine)`.
- Claude Desktop Cowork sessions (macOS) are read from `~/Library/Application Support/Claude/local-agent-mode-sessions` as a second source: tokens and cost count toward totals, the session title is the name, the first attached folder is the project (else `(cowork)`), rows carry a `COWORK` tag and no LAUNCH button (ADR-003).
- Top bar shows Claude plan usage (five-hour and seven-day limits) from Claude Desktop's `plan-usage-history.json`; hidden when the app has recorded nothing.

### Fixed

- After a failed load the dashboard shows dashes or says what could not be loaded, also on the first load: headline figures, projects, active sessions and WIP marks. They read as zero, as none, or as those of the previous machine. The machine picker stays visible and names the chosen machine while its filter is on.
- A status or summary that could not be saved is no longer shown as saved. The saved value stays, and a notice gives the reason.
- Messages from a model that the price source has stopped listing, such as Claude Opus 4.1, are priced at its last listed rates instead of Sonnet 5's or an older version's. Stored costs are corrected at the first start after the upgrade.
- A dated model id is no longer priced as a newer version whose number its date starts with (`claude-fable-5-20260601` as Fable 5.2), nor a version such as 4.10 as 4.1.
- Est. Manual in the rollup uses the configured time-saved multiplier. It was always eight times Claude Time.
- A price response with no Claude prices is logged and ignored. It was saved as an empty snapshot, which costed later messages at $0.
- Without a saved price history, Claude Opus and Sonnet 5.5 and 5.6, and Fable and Mythos 5.1 and 5.2, are priced at their own rates instead of an older version's.
- Without a saved price history, Claude Haiku 5.5 is priced at its own rates, over-100k tier included, instead of Sonnet 5 rates with a warning.
- A malformed entry in `session-state.json` no longer breaks the session table. It is left out, and the file it came from is kept beside it.
- LAUNCH on a search result uses that session's own project folder.
- Marking or clearing WIP no longer erases an edited summary.
- A pricing seed that cannot be used or saved no longer stops the server from starting. Without a usable seed or saved price history it runs without prices until a refresh succeeds.
- A model with no rate is warned about once per server run, not once for each of its messages.
- The server no longer keeps old versions of changed transcripts in memory.
- One-hour prompt-cache writes were billed at the five-minute rate, undercounting every session that used the one-hour TTL (all Cowork sessions and hundreds of Claude Code ones). Cache writes are now split by TTL from `usage.cache_creation`; one-hour tokens bill at 2× base input. Totals rise on upgrade.
- Cross-machine duplicate sessions are surfaced instead of silently dropped (MISSION-CONTROL-5ha). Precedence is now decided once per source — this machine first, then the machine with the most recent session, then by name — so a copied transcript history no longer wins ties and misattributes another machine's spend. A banner names the machine holding the copy and points at the agent-downlink mirror; `GET /api/duplicates` exposes the same report.
- SonarQube quality gate cleanup for multi-machine sources (PR #6): 3× S8476 same-origin percent-encoded client URLs in `public/app.js`, 1× S5145 log message built from `agent-downlink` config content read from the local filesystem (same trust boundary as the process) — all Accepted-with-rationale in SonarCloud, consistent with the PR #4 precedent below.
- SonarQube quality gate cleanup — all 107 open findings + 1 security hotspot resolved (PR #4)
  - Path-injection BLOCKERs in `server/scanner.js` fixed via `resolveWithin()` containment (sessionsDir within the Claude projects dir, scanPath within `$HOME`), with traversal tests; note: a scanPath outside `$HOME` now yields no projects
  - Transcript parser decomposed (cognitive complexity 110 → under limit), pinned by 12 new characterization tests in `server/parser.test.js`; tag-strip regex rewritten backtracking-safe
  - Express `x-powered-by` header disabled (version disclosure hotspot)
  - Frontend accessibility: keyboard + `role="button"` on clickable divs/spans, explicit button `type` attributes
  - User-influenced URL parts percent-encoded in `public/app.js` fetches
  - Mechanical cleanups across server + frontend: `node:` import prefixes, optional chaining, `toSorted`/`localeCompare`, `Number.parseInt/parseFloat`, Sets for membership checks, flattened nested ternaries, stable React keys
  - Test suite grew 81 → 96 tests
  - Accepted-with-rationale in SonarCloud: `beads.js` S4036 (intentional PATH lookup of `bd`), 2× S6549 (existence checks on contained paths), 2× S8476 (same-origin, percent-encoded client URLs)

### Added

- Story 6: Dynamic Pricing Service — fetches Claude API pricing from LiteLLM at startup and daily refresh
  - `server/pricing.js` fetches community pricing JSON at startup and every 24h while running
  - Prices stored as dated entries in `pricing-history.json` (gitignored, seeded from `server/pricing-seed.json`)
  - Historical sessions resolved to pricing in effect on their date (not repriced at current rates)
  - Offline-safe: falls back to last known history if LiteLLM unreachable
  - `pricing` block in `config.json` now acts as manual override only (optional, no longer required)
  - `config.example.json` no longer includes pricing block; unknown models fall back to latest known prices (or zero when unmatched)
  - Upgrade note: an existing `pricing` block in `config.json` overrides fetched pricing entirely — delete it unless you intend a manual override

- Story 2: Configurable Terminal Emulator for Session Launch — all 6 acceptance criteria implemented
  - `config.example.json` accepts `terminal` key (default: `ghostty`)
  - `restore.js` refactored with `TERMINALS` map, `buildLaunchArgs()` (pure), `findBinary()` (PATH check)
  - Full-support terminals: ghostty, alacritty, kitty (spawn with `-e` or positional args)
  - Partial-support terminals: cosmic-term (opens in project dir), zeditor (opens/focuses project)
  - Partial terminals return `resumeCommand`; Launch button transitions to "Copy Cmd" (blue) for clipboard copy
  - macOS + ghostty preserves existing AppleScript path; all others use cross-platform spawn
  - POST `/api/restore` reads terminal from config, passes to `restoreSession()`
  - 19 tests covering all terminals, platform routing, error paths, PATH validation, and injection prevention
- Story 3: Readable Adaptive Layout — responsive column visibility and typography baseline increase
  - Base type scale raised to 14px; no text rendered below ~11px (including chart labels)
  - Session table uses priority-based column config; both 1440px and 1280px breakpoints govern the session table's column priorities, hiding lower-priority columns progressively
  - Columns remain sortable and searchable when hidden; responsive breakpoints ensure legibility on laptops and desktops
- Story 4: Global Time-Window Selection — Grafana-style date range filtering
  - Drag horizontally on any chart to select a date window; all dashboard stats (stat tiles, charts, session table) instantly filter to range
  - Reset chip appears when window selected; Esc key clears selection
  - Server endpoints accept `from` and `to` query parameters for time-range filtering
- Story 5: Beads Metrics Integration — cost-per-bead and beads-closed/created tracking
  - Projects with `.beads/` directory display BEADS and $/BEAD stat tiles (closed count, created count, spend ÷ closed)
  - Metrics aggregated across projects when none selected; stat tiles absent entirely for projects without beads
  - Read-only integration via `bd export`; no write or state mutation

### Fixed

- Historical sessions were repriced at current rates; costs now resolve by session date (Story 6)
- Shell injection in `restore.js`: `cwd` and `sessionId` from HTTP request were interpolated bare into `bash -c` strings; now shell-quoted via `shellQuote()`
- Spawn promise race: `resolve()` fired synchronously before spawn `'error'` event could settle, causing silent false-success; now deferred via `process.nextTick` with a `settled` flag
- Fetch `.catch()` in Launch button silently swallowed network errors; now shows error feedback
- `clipboard.writeText()` in Copy Cmd handler was not awaited; "Copied!" could display before write succeeded
- CSS `--blue-dim` variable was not defined; button used hardcoded fallback that didn't match the theme

- Story 1: Subagent Usage Breakdown per Project — all 6 acceptance criteria implemented
  - `mergeSubagentMetrics()` increments `subagentCount` on parent session
  - `aggregateSessions()` returns `totalSubagentCount` across sessions
  - Session table has dedicated "Subs" column (sortable, blank when zero)
  - Tokens-by-Model rollup shows parent vs. subagent token attribution per model row
  - `subagentTokensByModel` tracked through merge and aggregation for attribution
  - 14 tests covering all new backend fields and edge cases
- Beads epic `lg8` with 5 child issues (lg8.1–lg8.5) and dependency chain for Story 1

### Fixed

- Subagent JSONL files (`{uuid}/subagents/*.jsonl`) were never scanned, hiding sonnet/haiku usage and undercounting tokens, costs, and tool calls
- `primaryModel` used first-seen model instead of highest-token-usage model, always showing "opus"

### Added

- Test suite using `node:test` with 8 tests for subagent discovery, metric merging, and primaryModel selection
- `npm test` script in package.json

### Changed

- Upgraded React from 18 to 19 (React 19 removed UMD builds; now loaded via esm.sh CDN + import maps)
- Switched app.js from global destructuring to ESM imports for React
- Upgraded minimum Node.js version from v18 to v24 LTS (v18 reached EOL April 2025)
- Added `.nvmrc` pinning Node 24 for nvm/fnm users
- Added `engines` field to `package.json` enforcing Node >=24.0.0
- Filled in `infra.md` with actual project runtime, framework, and architecture details
- Filled in `sbom.md` technology stack table (Node 24.x, Express ^4.21.0, Chokidar ^3.6.0)

### Added

- Initial project scaffold from vibe-md-templates + VEAP best practices
- Context files: claude.md, prd.md, workflow.md, security.md, infra.md, sbom.md, tests.md
- VEAP additions: me.md (symlink), voice.md (symlink), team.md, links.md, integrations.md
- Scribe and Quartermaster agent systems
- Session commands: /gogogo, /wrapup, /story
- Beads issue tracking initialized

---

## [0.1.0] - 2026-03-15

### Added

- Project scaffolded with full context file structure
- Agent systems (Scribe + Quartermaster) with all specialist sub-agents
- Working directories: context/drafts, references, decisions, daily-notes, projects, templates
