# MISSION-CONTROL

A local dashboard for monitoring Claude Code sessions across all your projects. Tracks costs, token usage, time savings, and lets you resume sessions -- all from a single pane of glass.

Built for anyone using [Claude Code](https://docs.anthropic.com/en/docs/claude-code) who wants visibility into how their AI-assisted development time is being spent.

## What It Does

- **Discovers projects automatically** from Claude Code's own session transcripts -- no directory to configure
- **Parses session data** from Claude Code's JSONL files to extract token counts, costs, models used, tools called, and auto-generated summaries
- **Calculates costs** per session using pricing fetched from LiteLLM at startup and refreshed daily
- **Estimates time saved** based on a configurable multiplier (e.g., "this would have taken 8x longer without Claude")
- **Interactive charts** -- usage trends, model split over time, monthly spend vs. plan limits
- **Time-window filtering** -- drag horizontally on any chart (Grafana-style) to select a date range; all dashboard stats and tables instantly filter to your window. Hit Esc or the reset chip to clear.
- **Beads integration** -- projects with a `.beads/` directory show BEADS (closed/created) and $/BEAD cost-per-bead metrics, aggregated across projects when none selected, read-only from `bd export`
- **Session management** -- mark sessions as WIP/Complete, edit summaries, search across all sessions; adaptive layout hides lower-priority columns on smaller screens for legibility
- **Resume sessions** -- launch a Claude Code `--resume` directly from the dashboard into your configured terminal

## Screenshot

![MISSION-CONTROL Dashboard](public/screenshot.png)

## Prerequisites

- **Node.js** 24.15 or later (LTS)
- **Claude Code CLI** installed and configured (this reads Claude Code's local data files)
- A supported terminal emulator (optional, for the session resume/launch feature): Ghostty, Alacritty, Kitty, COSMIC Terminal, or Zed

MISSION-CONTROL is read-only against your Claude Code data. It reads `.jsonl` session files and process metadata but never modifies them.

## Setup

```bash
# Clone the repo
git clone https://github.com/YOUR_USERNAME/MISSION-CONTROL.git
cd MISSION-CONTROL

# Install dependencies (Express, esbuild and smol-toml)
npm install

# Create your local config
cp config.example.json config.json
```

Edit `config.json` with your paths:

```json
{
  "claudeDir": "/Users/you/.claude",
  "port": 9000
}
```

| Field | What it is |
|-------|-----------|
| `claudeDir` | Path to your `~/.claude` directory where Claude Code stores session data. Usually `~/.claude`. |
| `port` | Server port. Default `9000`. |

Tilde paths (`~/projects`) are expanded automatically.

## Running

```bash
# Development (auto-restarts on file changes)
npm run dev

# Production
npm start
```

Then open [http://localhost:9000](http://localhost:9000).

The server listens on `127.0.0.1` only. The API has no authentication, so it is not reachable from other machines. Requests whose `Host` header is not `localhost` or `127.0.0.1` are rejected, which blocks DNS rebinding from web pages.

## How It Works

### Project Discovery

MISSION-CONTROL reads every session transcript under `~/.claude/projects`. A session's project is its launch directory relative to your home, so `~/workspace/foo` and a worktree at `~/workspace/foo/.worktrees/bar` both count toward `workspace/foo`. Sessions launched outside your home directory appear under `(temp)`.

### Session Parsing

Each session file is a sequence of JSON lines containing user messages, assistant responses (with token usage), and system events. The parser extracts:

- **Token counts** -- input, output, cache read, cache write (per model)
- **Cost** -- calculated from token counts and fetched pricing (date-aware; config override optional)
- **Summary** -- auto-generated from the first few user messages and tool actions
- **Duration** -- from first to last timestamp
- **Tool usage** -- counts of Edit, Write, Bash, Grep, etc.
- **Turn count** -- number of assistant responses

Claude Code writes one line per content block and copies earlier messages into resumed sessions, so usage is counted once per API message.

### Session Index

Parsed sessions are kept in `session-index.db`, a SQLite file in the repository root (gitignored, readable only by you). When the server starts, and each time the page loads, only new and changed transcripts are read. The first start reads all of them, which can take a while with a long history.

If a transcript folder, a transcript or a `history.jsonl` may not be read for lack of permission, the sessions already in the index stay, everything else is refreshed, and the dashboard names the path in a notice until access is restored.

The index is a cache. Delete it whenever you like: stop the server, remove `session-index.db`, `session-index.db-wal` and `session-index.db-shm`, and the next start builds it again from the transcripts. WIP marks and edited summaries are in `session-state.json` and prices in `pricing-history.json`, so nothing is lost. The server also rebuilds the index by itself when the file is damaged or the code that fills it changes.

### Checking the counts

`npm run reconcile` compares the dashboard's token counts with the totals Claude Code records in `~/.claude.json`, and fails when recent sessions typically disagree. The pre-push hook runs it; enable the hooks with `git config core.hooksPath .beads/hooks`.

### Pricing

MISSION-CONTROL fetches Claude API pricing from LiteLLM's community JSON at startup and refreshes it every 24 hours while running. Prices are stored as dated entries in `pricing-history.json` (gitignored, seeded with a baseline on first run). This ensures historical sessions retain the pricing in effect on their date, rather than being repriced at current rates. A model that LiteLLM no longer lists keeps its last listed rates, and one used before it was listed takes its first. Models that charge more for prompts over 100,000 tokens (cache reads and writes included) are costed at the higher rates for those messages; a snapshot recorded without those rates borrows them from a later one with the same base rates. The app is offline-safe — if LiteLLM is unreachable, does not answer within 5 seconds or lists no Claude prices, it falls back to the last known historical pricing.

The `pricing` key in `config.json` acts as a manual override for any model, useful when you need to test specific rates or apply custom adjustments. If you're upgrading and already have a `pricing` block in your `config.json`, it will override fetched pricing entirely — delete it unless you intend a manual override.

### Time Saved Estimation

The "time saved" metric uses a configurable multiplier representing how much longer the task would have taken without AI assistance. Built-in presets:

| Preset | Multiplier | Interpretation |
|--------|-----------|----------------|
| Non-Programmer / Executive | 8x | Would have taken 8x longer (or required hiring someone) |
| Junior Developer | 2.5x | Significant speedup on unfamiliar tasks |
| Mid-Level Developer | 1.8x | Moderate acceleration |
| Senior Developer | 1.3x | Incremental time savings |

The dashboard's top bar shows the multiplier in use. Durations count 24-hour days, months of a twelfth of a year and years of 365.25 days.

### Session Resume

Clicking "Launch" on a session opens your configured terminal and resumes the Claude Code session. Set the `terminal` field in `config.json`:

```json
{
  "terminal": "alacritty"
}
```

| Terminal | Platform | Behavior |
|----------|----------|----------|
| `ghostty` (default) | macOS | AppleScript: opens Ghostty, creates new window, runs resume command |
| `ghostty` | Linux | Spawns with `-e` flag, runs resume command |
| `alacritty` | Any | Spawns with `-e` flag, runs resume command |
| `kitty` | Any | Spawns with positional args, runs resume command |
| `cosmic-term` | Linux | Opens in project directory; resume command available via "Copy Cmd" button |
| `zeditor` | Any | Opens/focuses project in Zed; resume command available via "Copy Cmd" button |

For terminals that don't support executing a command directly (cosmic-term, zeditor), the Launch button transitions to "Copy Cmd" so you can paste `claude --resume <id>` into the terminal yourself.

## Multiple machines (agent-downlink)

If [agent-downlink](https://github.com/jwp23/agent-downlink) is installed, MISSION-CONTROL reads every machine's sessions from its mirror (`mirror/<machine>/claude-code/projects/`), including this machine's. A machine picker appears in the top bar, the session table gains a Machine column, and the rollup shows a By Machine breakdown. Data is as fresh as the last downlink run.

The same project on two machines is matched by its path relative to home, so `~/workspace/foo` on both machines is one project.

Beads are read from the local checkout only, so `$/Bead` is labelled "(this machine)" and divides this machine's spend by locally counted closures.

Session ids are UUIDs, so two machines sharing one is never coincidence — it means a transcript history was copied between them (a migration, a restored backup, two downlink configs on one host). MISSION-CONTROL credits those sessions to a single machine, preferring this one and otherwise the machine with the most recent session, and shows a banner naming the copy. The fix is to remove the stale machine from your agent-downlink mirror.

## Dashboard Features

### Top Bar
Global stats at a glance -- project count, session count, total estimated cost, time saved, and the active multiplier.

### Sidebar
All discovered projects listed with session counts. Green indicators show which projects have active Claude Code sessions running. Click a project to filter, or "All Projects" for the aggregate view.

### Charts Panel (collapsible)
Each chart takes a full-width row. The charts fill the free height while the session table is folded, and shrink when it is open. Drag across a chart to zoom into a period. Usage Over Time and Model Split plot a point per day for windows up to 90 days, per week (from Monday) up to a year, and per month beyond that. Periods without usage show as zero in Usage Over Time and as a gap in Model Split; dragging over weeks or months selects all of their days. Days, months and selected date ranges follow the browser's time zone.

- **Usage Over Time** -- Token usage and cost over time (dual-axis line chart)
- **Model Split** -- Percentage breakdown of token usage over time, one band and color per model. The legend names up to six models with the highest average daily share; `+N` lists every model. Hover the chart to see a point's models, largest first
- **Monthly Spend** -- Bar chart of monthly costs with a $100/month reference line

### Session Table (collapsible)
Folded by default; click the header above it (or press Enter on it) to open or fold it, and the choice is remembered. Searching or turning on WIP shows the table while the filter is active.

- Sort by any column (date, tokens, cost, duration)
- **Status dots** -- click to cycle through WIP / Complete / unmarked
- **Editable summaries** -- double-click to override the auto-generated summary
- **Search** -- filter sessions by summary text or session ID

### Rollup Panel
Expanded stats for the current view: token breakdown by model, total tool calls, and time metrics (Claude time vs. estimated manual time vs. time saved).

## Configuration

`config.json` is gitignored. Your local config persists across pulls. If no `config.json` exists, the app falls back to `config.example.json` with default values.

### Optional Claude Code Context Files

The `.claude/` directory can contain optional context files (`me.md`, `voice.md`, `team.md`, `links.md`) for personalizing how Claude Code behaves within this project. These are gitignored -- they're for your local setup, not required to run the dashboard.

## API Endpoints

All endpoints return JSON.

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/projects` | List all discovered projects with aggregate stats |
| `GET` | `/api/sessions` | One page of sessions, as `{ total, rows }`. Takes the scope parameters plus `q`, `status=wip`, `sort`, `dir`, `offset` and `limit` (default 100, at most 500) |
| `GET` | `/api/sessions/:id` | Detailed session metrics |
| `GET` | `/api/stats` | Global aggregate statistics |
| `GET` | `/api/usage-stats` | Token/cost breakdown per day, week or month, depending on the length of the window, plus the daily breakdown (filterable by project) |
| `GET` | `/api/monthly-stats` | Monthly token/cost breakdown (filterable by project) |
| `GET` | `/api/machines` | Per-machine totals; `[]` when there is a single source |
| `GET` | `/api/duplicates` | Machines whose transcripts are a copy of another machine's |
| `GET` | `/api/unreadable` | Paths the last refresh had no permission to read; `[]` when healthy |
| `GET` | `/api/active` | Currently running Claude Code sessions |
| `GET` | `/api/plan-usage` | Claude plan usage (five-hour and seven-day limits) |
| `GET` | `/api/wip` | Sessions marked as WIP, with each one's `projectKey` and `machine` |
| `GET` | `/api/config` | Current configuration |
| `PUT` | `/api/config` | Update configuration. A `timeSaved` must have a `multiplier` above 0 |
| `PUT` | `/api/sessions/:id/status` | Set session status (wip/complete/null); `null` clears it |
| `PUT` | `/api/sessions/:id/summary` | Edit session summary |
| `POST` | `/api/restore/:id` | Resume session in configured terminal |

## Tech Stack

- **Server:** Node.js 24 LTS (24.15 or later) + Express
- **Storage:** SQLite, through Node's built-in `node:sqlite`
- **Frontend:** React 19 (via esm.sh CDN); the server transpiles its JSX with esbuild as each file is requested
- **agent-downlink config:** smol-toml, a TOML parser
- **Styling:** Custom CSS with IBM Plex Mono
- **Dependencies:** 3 production packages (`esbuild`, `express`, `smol-toml`)

No build step, no bundle and no generated files. `npm install` and go.

## License

MIT
