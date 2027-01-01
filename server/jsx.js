const fs = require('node:fs/promises');
const path = require('node:path');
const esbuild = require('esbuild');

const OPTIONS = { loader: 'jsx', jsx: 'automatic', sourcemap: 'inline' };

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
    const file = path.resolve(root, `.${name}`);
    if (!file.startsWith(root + path.sep)) return next();
    try {
      const source = await fs.readFile(file, 'utf8');
      const { code } = await esbuild.transform(source, { ...OPTIONS, sourcefile: path.relative(root, file) });
      res.set('Cache-Control', 'no-cache').type('text/javascript').send(code);
    } catch (err) {
      if (err.code === 'ENOENT') return next();
      console.error(err.message);
      res.status(500).type('text/plain').send(err.message);
    }
  };
}

module.exports = { serveJsx };
