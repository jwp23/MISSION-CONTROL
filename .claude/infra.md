# Infrastructure

Purpose: This file describes the project's technical foundation — hosting, languages, coding standards, and how to run the code.

---

## What We're Building

- **Programming Language:** JavaScript (Node.js 24.x LTS, 24.15 or later)
- **Main Framework/Tool:** Express 4.x
- **A Quick Summary:** Local dashboard for monitoring Claude Code sessions — see `prd.md` for full details

---

## How to Run It

- **Installation Command:** `npm install`
- **Startup Command:** `npm start` (production) or `npm run dev` (auto-restart via `node --watch`)
- **Local Address:** `http://localhost:9000`

---

## Project Architecture & Conventions

- **Framework:** Express 4. No build step: the server transpiles the frontend's JSX with esbuild on request (`docs/adr/005-esbuild-transpile-on-request.md`)
- **Directory Structure:**
  - `server/` — Express server and API routes
  - `public/` — Static frontend assets (HTML, CSS, React 19 loaded via esm.sh CDN); see "Where things live" in `CLAUDE.md`
  - `config.example.json` — Default configuration template

---

## Code Generation Style Guide

- **Variable Naming:** camelCase
- **File Naming:** kebab-case
- **Linting:** None configured — keep code simple and consistent

---

## Where It Lives

- **Hosting Provider:** Local-only (runs on developer machine)
- **External Services:** None — reads Claude Code's local `.jsonl` files, or the agent-downlink mirror when present

---

## Data Storage

- **Data Storage Method:** Claude Code JSONL session files are the source of truth, read from the agent-downlink mirror when configured. Parsed sessions are kept in `session-index.db`, a local SQLite index (`node:sqlite`, no npm package)
- **The index is a cache:** deleting `session-index.db` with its `-wal` and `-shm` files loses nothing but the time to rebuild it; the next server start does so. It is never synced between machines
- **What cannot be rebuilt** stays in JSON files: WIP marks and edited summaries in `session-state.json`, prices in `pricing-history.json`, config in `config.json` (all gitignored)
- **Schema Details:** `server/session-index.js`; design in `docs/designs/session-index.md`, decision in `docs/adr/004-sqlite-session-index.md`
