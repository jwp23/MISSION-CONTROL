const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { scratchServer } = require('./test-server');

describe('config.save', () => {
  let root, config, configPath;

  beforeEach(async () => {
    ({ root } = await scratchServer());
    configPath = path.join(root, 'config.json');
    config = require(path.join(root, 'server', 'config.js')); // reads and writes the scratch config.json
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
  const modeOf = (file) => fs.statSync(file).mode & 0o777;
  const leftovers = () => fs.readdirSync(root).filter((name) => name.startsWith('config.json') && name !== 'config.json');

  /** Runs `change` on a full disk: part of the data is written, then the write fails. */
  function onFullDisk(change) {
    const writeFile = fs.writeFileSync;
    const write = mock.method(fs, 'writeFileSync', (file, data, options) => {
      writeFile(file, data.slice(0, 10), options);
      throw new Error('ENOSPC');
    });
    try {
      change();
    } finally {
      write.mock.restore();
    }
  }

  it('leaves the file and the configuration whole when a write fails part way', () => {
    const before = fs.readFileSync(configPath, 'utf8');
    const loaded = structuredClone(config.get());

    onFullDisk(() => assert.throws(() => config.save({ terminal: 'kitty' }), /ENOSPC/));

    assert.equal(fs.readFileSync(configPath, 'utf8'), before);
    assert.deepEqual(config.get(), loaded);
    assert.deepEqual(leftovers(), []);
  });

  it('leaves nothing behind when the file cannot be replaced', () => {
    config.get();
    fs.rmSync(configPath);
    fs.mkdirSync(configPath);

    assert.throws(() => config.save({ terminal: 'kitty' }), { code: 'EISDIR' });

    assert.deepEqual(leftovers(), []);
  });

  it('creates the file when there is none', () => {
    config.get();
    fs.rmSync(configPath);

    config.save({ terminal: 'kitty' });

    assert.equal(readJson(configPath).terminal, 'kitty');
    assert.deepEqual(leftovers(), []);
  });

  for (const mode of [0o600, 0o666]) {
    it(`keeps the mode ${mode.toString(8)} of the file`, () => {
      fs.chmodSync(configPath, mode);

      config.save({ terminal: 'kitty' });

      assert.equal(readJson(configPath).terminal, 'kitty');
      assert.equal(modeOf(configPath), mode);
    });
  }

  it('does not replace a file that is read-only', { skip: process.getuid?.() === 0 && 'root can write to any file' }, () => {
    fs.chmodSync(configPath, 0o400);

    assert.throws(() => config.save({ terminal: 'kitty' }), { code: 'EACCES' });

    assert.equal(readJson(configPath).terminal, undefined);
  });

  describe('of a symlinked file', () => {
    let target;

    beforeEach(() => {
      fs.mkdirSync(path.join(root, 'dotfiles'));
      target = path.join(root, 'dotfiles', 'mission-control.json');
      fs.renameSync(configPath, target);
      fs.symlinkSync(path.join('dotfiles', 'mission-control.json'), configPath);
    });

    it('writes to the file it points to, and keeps the link and the mode', () => {
      fs.chmodSync(target, 0o600);

      config.save({ terminal: 'kitty' });

      assert.equal(fs.readlinkSync(configPath), path.join('dotfiles', 'mission-control.json'));
      assert.equal(readJson(target).terminal, 'kitty');
      assert.equal(modeOf(target), 0o600);
      assert.deepEqual(fs.readdirSync(path.dirname(target)), ['mission-control.json']);
    });

    it('creates the file it points to when that is missing', () => {
      config.get();
      fs.rmSync(target);

      config.save({ terminal: 'kitty' });

      assert.equal(fs.lstatSync(configPath).isSymbolicLink(), true);
      assert.equal(readJson(target).terminal, 'kitty');
    });

    it('gives the error of the file system for a link that leads back to itself', () => {
      config.get();
      fs.rmSync(target);
      fs.symlinkSync(configPath, target);

      assert.throws(() => config.save({ terminal: 'kitty' }), { code: 'ELOOP' });
    });

    it('leaves the file it points to whole when a write fails part way', () => {
      const before = fs.readFileSync(target, 'utf8');

      onFullDisk(() => assert.throws(() => config.save({ terminal: 'kitty' }), /ENOSPC/));

      assert.equal(fs.readFileSync(target, 'utf8'), before);
      assert.deepEqual(fs.readdirSync(path.dirname(target)), ['mission-control.json']);
    });
  });
});
