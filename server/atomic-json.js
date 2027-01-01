/** JSON files that are whole at any moment: written beside their place, then renamed into it. */

const fs = require('node:fs');
const path = require('node:path');

/** Remove what a failed write has left. Never throws, so that the error of the write is the one reported. */
function discard(tmpPath) {
  try {
    fs.unlinkSync(tmpPath);
  } catch {
    // The write may have failed before there was a file
  }
}

/** Write `value` beside `file`, with its mode if it exists, to be renamed into place, and give the path. */
function writeTmp(file, value) {
  const tmpPath = `${file}.tmp`;
  const mode = fs.statSync(file, { throwIfNoEntry: false })?.mode;
  try {
    // Created with the mode, so a private file is never readable by others; the umask can take bits from it
    fs.writeFileSync(tmpPath, JSON.stringify(value, null, 2), { mode });
    if (mode !== undefined) fs.chmodSync(tmpPath, mode);
  } catch (err) {
    discard(tmpPath);
    throw err;
  }
  return tmpPath;
}

/**
 * The file that `file` stands for when it is a symlink, which need not exist; else `file` itself.
 * Throws ELOOP when the links lead round in a circle.
 */
function linkTarget(file) {
  if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) return file;
  fs.statSync(file, { throwIfNoEntry: false }); // follows every link, so it finds a circle
  return linkTarget(path.resolve(fs.realpathSync(path.dirname(file)), fs.readlinkSync(file)));
}

/** Save `value` as `file`, keeping its mode and any symlink. A save that throws leaves the file as it was. */
function writeJson(file, value) {
  const target = linkTarget(file);
  const tmpPath = writeTmp(target, value);
  try {
    fs.renameSync(tmpPath, target);
  } catch (err) {
    discard(tmpPath);
    throw err;
  }
}

module.exports = { linkTarget, writeJson, writeTmp };
