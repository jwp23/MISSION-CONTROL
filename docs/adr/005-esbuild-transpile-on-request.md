# ADR-005: Transpile JSX in the server, on request, with esbuild

**Date:** 2026-12-31
**Status:** Accepted

## Context

The frontend was one `public/app.js`, transpiled in the browser by Babel
standalone. Finding code in it was hard, and it could not simply be split:
Babel transpiled only the files named in `text/babel` script tags, so a file
that imported another one holding JSX gave a blank page.

## Decision

Add `esbuild` as a production dependency. `server/jsx.js` transpiles each
`public/*.js` file when it is requested and sends it with
`Cache-Control: no-cache`, so the browser revalidates it. The files are ordinary
ES modules that import each other. Pure logic stays in `.mjs` files, served as
they are and imported directly by the tests. React still comes from esm.sh.

## Trade-offs

- A transpiler in the server over rewriting the JSX as `htm` templates: the
  components keep their markup. Cost: a third production package, with a native
  binary per platform (11 MB on Linux x64).
- Transpiling on request over a bundling build step: `npm start` and
  `npm run dev` are unchanged and no generated file can go stale. Cost: the
  server does the work on each request, and the browser fetches every module
  separately.
- Over custom loading in the browser (shared globals or blob URLs): import
  lines show where code lives and there is no module loader to maintain.
- A syntax error shows as a blank page; the response (500) and the server log
  name the file and line.
