# Software Bill of Materials (SBOM)

Purpose: Lists all approved technologies, libraries, and dependencies with their specific versions.

---

## 0. Technology Stack Overview

| Category | Component | Version | Rationale |
|----------|-----------|---------|-----------|
| Runtime | Node.js | 24.x LTS, 24.15 or later | EOL policy — always track current LTS; `node:sqlite` was experimental before 24.15 |
| Storage | SQLite (`node:sqlite`) | Built into Node.js | Session index (ADR-004); no npm package or native build |
| Server | Express | ^4.21.0 | Lightweight HTTP framework |
| Transpiler | esbuild | ^0.28.2 | Serves the frontend's JSX as plain JavaScript (ADR-005); installs a native binary per platform |
| Config parsing | smol-toml | ^1.8.0 | Reads the agent-downlink config (ADR-001) |
| Frontend (CDN) | React | 19.x | UI library — loaded via esm.sh CDN (React 19 dropped UMD) |
| Frontend (CDN) | React DOM | 19.x | React renderer — loaded via esm.sh CDN |

---

## 1. Version Management & Updates

- **Update Strategy:** Track current Node.js LTS. Update dependencies via `npm update` with manual review.
- **Security Scanning:** `npm audit` before releases.

---

## 2. Documentation & Resources

- [Node.js LTS schedule](https://nodejs.org/en/about/releases/)
- [Express docs](https://expressjs.com/)
- [esbuild docs](https://esbuild.github.io/)
- [smol-toml docs](https://github.com/squirrelchat/smol-toml)
