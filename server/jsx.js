const fs = require('node:fs/promises');
const path = require('node:path');
const esbuild = require('esbuild');
const { DEAD_END_CODES, resolveWithin } = require('./paths');

const OPTIONS = { loader: 'jsx', jsx: 'automatic', sourcemap: 'inline' };

// What reading gives for an address that names no script; a NUL byte is an invalid argument
const NO_SCRIPT_CODES = new Set([...DEAD_END_CODES, 'ENOENT', 'EISDIR', 'ERR_INVALID_ARG_VALUE']);

/** Serves the .js files inside `dir`, which hold JSX, as the plain JavaScript browsers run. */
function serveJsx(dir) {
  const root = path.resolve(dir);
  return async (req, res, next) => {
    if (!['GET', 'HEAD'].includes(req.method) || !req.path.endsWith('.js')) return next();
    let name;
    try {
      name = decodeURIComponent(req.path);
    } catch {
      return next(); // not an address of any file
    }
    if (name.split('/').some((segment) => segment.startsWith('.'))) return next();
    const file = resolveWithin(root, `.${name}`);
    if (!file) return next();
    try {
      const source = await fs.readFile(file, 'utf8');
      const { code } = await esbuild.transform(source, { ...OPTIONS, sourcefile: path.relative(root, file) });
      res.set('Cache-Control', 'no-cache').type('text/javascript').send(code);
    } catch (err) {
      if (NO_SCRIPT_CODES.has(err.code)) return next();
      console.error(err.message);
      // A transform failure lists its errors and names the file relative to `dir`; others may hold full paths
      const body = err.errors ? err.message : 'The script could not be served. The server log says why.';
      res.status(500).type('text/plain').send(body);
    }
  };
}

module.exports = { serveJsx };
