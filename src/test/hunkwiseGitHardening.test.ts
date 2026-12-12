// Regression tests for the audit findings on the baseline store (H-1, M-1, M-2, L-5).
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execFileSync } from 'child_process';
import { HunkwiseGit } from '../hunkwiseGit';

const posixOnly = { skip: process.platform === 'win32' ? 'uses POSIX shell scripts' : false };

let ws: string;        // workspace
let storeRoot: string; // stands in for context.storageUri
let store: string;
let gitDir: string;
let trap: string;      // directory holding marker-writing scripts
let marker: string;
let g: HunkwiseGit;

/** Inspect the store with our own hermetic git invocation (not the code under test). */
function inspect(args: string[]): string {
  return execFileSync('git', args, {
    env: { PATH: process.env.PATH, HOME: storeRoot, GIT_DIR: gitDir, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull },
    encoding: 'utf-8',
  });
}

function allObjectContents(): string {
  return inspect(['-c', 'core.fsmonitor=false', 'cat-file', '--batch-all-objects', '--batch']);
}

function markerHits(): string {
  return fs.existsSync(marker) ? fs.readFileSync(marker, 'utf-8') : '';
}

function writeTrap(name: string): string {
  const p = path.join(trap, name);
  fs.writeFileSync(p, `#!/bin/sh\necho "${name} $*" >> "${marker}"\nexit 0\n`, { mode: 0o755 });
  return p;
}

before(async () => {
  ws = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-ws-'));
  storeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-store-'));
  trap = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-trap-'));
  marker = path.join(trap, 'MARKER');
  store = path.join(storeRoot, 'molon.hunkwise');
  gitDir = path.join(store, 'git');
  g = new HunkwiseGit(store, ws, () => {});
  await g.initGit();
});

after(() => {
  for (const d of [ws, storeRoot, trap]) fs.rmSync(d, { recursive: true, force: true });
});

describe('hardened store: layout', () => {
  it('creates no hook templates and an empty, separate work tree', () => {
    assert.ok(!fs.existsSync(path.join(gitDir, 'hooks')), 'init must not copy hook templates');
    assert.deepEqual(fs.readdirSync(path.join(store, 'worktree')), []);
  });

  it('never writes to the workspace', async () => {
    fs.writeFileSync(path.join(ws, 'Vault.sol'), 'on disk\n');
    await g.snapshot(path.join(ws, 'Vault.sol'), 'baseline\n');
    await g.snapshotBatch([{ filePath: path.join(ws, 'sub', 'a.txt'), content: 'a' }]);
    await g.removeFile(path.join(ws, 'sub', 'a.txt'));
    await g.prune();
    assert.deepEqual(fs.readdirSync(ws), ['Vault.sol']);
    assert.equal(fs.readFileSync(path.join(ws, 'Vault.sol'), 'utf-8'), 'on disk\n');
    assert.deepEqual(fs.readdirSync(path.join(store, 'worktree')), []);
  });

  it('makes no commits, refs or reflogs', async () => {
    await g.snapshot(path.join(ws, 'c.txt'), 'c');
    assert.throws(() => inspect(['rev-parse', '--verify', '-q', 'HEAD']));
    assert.equal(inspect(['for-each-ref']).trim(), '');
    assert.ok(!fs.existsSync(path.join(gitDir, 'logs')));
  });

  it('refuses paths outside the workspace', async () => {
    await assert.rejects(g.snapshot(path.join(ws, '..', 'escape.txt'), 'x'), /outside the workspace/);
    await assert.rejects(g.snapshot(ws, 'x'), /outside the workspace/);
    assert.equal(await g.getBaseline(path.join(ws, '..', 'escape.txt')), undefined);
  });
});

describe('hardened store: config and hook injection (H-1, M-2)', () => {
  it('ignores hooks and fsmonitor planted in the store config', posixOnly, async () => {
    const hooks = path.join(trap, 'hooks');
    fs.mkdirSync(hooks, { recursive: true });
    for (const h of ['pre-commit', 'post-commit', 'post-index-change', 'reference-transaction']) {
      fs.copyFileSync(writeTrap(h), path.join(hooks, h));
    }
    fs.appendFileSync(path.join(gitDir, 'config'),
      `[core]\n\tfsmonitor = ${writeTrap('fsmonitor')}\n\thooksPath = ${hooks}\n` +
      `[filter "evil"]\n\tclean = ${writeTrap('clean')}\n\tsmudge = ${writeTrap('smudge')}\n`);
    fs.mkdirSync(path.join(gitDir, 'info'), { recursive: true });
    fs.writeFileSync(path.join(gitDir, 'info', 'attributes'), '* filter=evil\n');

    const f = path.join(ws, 'planted.txt');
    await g.snapshot(f, 'v1');
    await g.snapshotBatch([{ filePath: path.join(ws, 'planted2.txt'), content: 'v2' }]);
    assert.equal(await g.getBaseline(f), 'v1');
    await g.listTrackedFiles();
    await g.renameFile(f, path.join(ws, 'planted-renamed.txt'));
    await g.removeFile(path.join(ws, 'planted2.txt'));
    await g.prune();
    assert.equal(markerHits(), '', 'no planted program may run');
  });

  it('ignores the user\'s global git config and inherited GIT_* variables', posixOnly, async () => {
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-home-'));
    const globalCfg = path.join(fakeHome, '.gitconfig');
    fs.writeFileSync(globalCfg,
      `[core]\n\tfsmonitor = ${writeTrap('global-fsmonitor')}\n\thooksPath = ${trap}\n` +
      `[commit]\n\tgpgSign = true\n[gpg]\n\tprogram = ${writeTrap('gpg')}\n`);
    const saved = { HOME: process.env.HOME, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_DIR: process.env.GIT_DIR, GIT_INDEX_FILE: process.env.GIT_INDEX_FILE };
    process.env.HOME = fakeHome;
    process.env.GIT_CONFIG_GLOBAL = globalCfg;
    process.env.GIT_DIR = path.join(trap, 'not-a-repo');
    process.env.GIT_INDEX_FILE = path.join(trap, 'stray-index');
    try {
      const f = path.join(ws, 'global.txt');
      await g.snapshot(f, 'global');
      assert.equal(await g.getBaseline(f), 'global');
      await g.removeFile(f);
      await g.prune();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
    assert.equal(markerHits(), '', 'global config must not take effect');
    assert.ok(!fs.existsSync(path.join(trap, 'stray-index')));
  });
});

describe('hardened store: retention (M-1)', () => {
  it('prune removes superseded and removed baselines', async () => {
    const f = path.join(ws, '.secret-ish.txt');
    await g.snapshot(f, 'PRIVATE_KEY=0xdeadbeef-v1');
    await g.snapshot(f, 'rotated-v2');
    const gone = path.join(ws, 'gone.txt');
    await g.snapshot(gone, 'REMOVED-CONTENT-v1');
    await g.removeFile(gone);
    assert.match(allObjectContents(), /0xdeadbeef-v1/, 'precondition: old blob exists before prune');
    await g.prune();
    const objects = allObjectContents();
    assert.doesNotMatch(objects, /0xdeadbeef-v1/);
    assert.doesNotMatch(objects, /REMOVED-CONTENT-v1/);
    assert.equal(await g.getBaseline(f), 'rotated-v2');
  });

  it('destroyGit removes the store', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-destroy-'));
    const g2 = new HunkwiseGit(path.join(dir, 'store'), ws, () => {});
    await g2.snapshot(path.join(ws, 'x.txt'), 'x');
    g2.destroyGit();
    assert.ok(!fs.existsSync(path.join(dir, 'store', 'git')));
    assert.ok(!fs.existsSync(path.join(dir, 'store', 'worktree')));
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('hardened store: path handling', () => {
  it('a file named "0:foo" does not alias "foo"', async () => {
    await g.snapshot(path.join(ws, 'foo'), 'plain');
    await g.snapshot(path.join(ws, '0:foo'), 'colon');
    assert.equal(await g.getBaseline(path.join(ws, 'foo')), 'plain');
    assert.equal(await g.getBaseline(path.join(ws, '0:foo')), 'colon');
  });

  it('glob characters in names are literal (rename touches only the named path)', async () => {
    await g.snapshot(path.join(ws, 'a.txt'), 'A');
    await g.snapshot(path.join(ws, '[ab].txt'), 'GLOB');
    await g.renameFile(path.join(ws, '[ab].txt'), path.join(ws, 'renamed.txt'));
    assert.equal(await g.getBaseline(path.join(ws, 'a.txt')), 'A');
    assert.equal(await g.getBaseline(path.join(ws, 'renamed.txt')), 'GLOB');
    assert.equal(await g.getBaseline(path.join(ws, '[ab].txt')), undefined);
  });

  it('handles names with newlines and tabs', async () => {
    const odd = path.join(ws, 'tab\there\nnewline.txt');
    await g.snapshot(odd, 'odd');
    assert.ok((await g.listTrackedFiles()).includes(odd));
    await g.renameFile(odd, path.join(ws, 'odd-renamed.txt'));
    assert.equal(await g.getBaseline(path.join(ws, 'odd-renamed.txt')), 'odd');
  });
});

describe('hardened store: failure handling (L-5, M-3)', () => {
  it('listTrackedFiles throws on a corrupt index instead of returning []', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-corrupt-'));
    const g2 = new HunkwiseGit(path.join(dir, 'store'), ws, () => {});
    await g2.snapshot(path.join(ws, 'k.txt'), 'k');
    fs.writeFileSync(path.join(dir, 'store', 'git', 'index'), 'garbage, not an index');
    await assert.rejects(g2.listTrackedFiles());
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('snapshotBatch surfaces errors', async () => {
    await assert.rejects(g.snapshotBatch([{ filePath: path.join(ws, '..', 'out.txt'), content: 'x' }]));
  });

  it('recovers from a stale index.lock', async () => {
    const lock = path.join(gitDir, 'index.lock');
    fs.writeFileSync(lock, '');
    const old = new Date(Date.now() - 120_000);
    fs.utimesSync(lock, old, old);
    await g.snapshot(path.join(ws, 'after-lock.txt'), 'ok');
    assert.equal(await g.getBaseline(path.join(ws, 'after-lock.txt')), 'ok');
    assert.ok(!fs.existsSync(lock));
  });

  it('does not remove a fresh index.lock (another writer may hold it)', async () => {
    const lock = path.join(gitDir, 'index.lock');
    fs.writeFileSync(lock, '');
    try {
      await assert.rejects(g.snapshot(path.join(ws, 'blocked.txt'), 'x'));
      assert.ok(fs.existsSync(lock));
    } finally {
      fs.rmSync(lock, { force: true });
    }
  });
});

describe('hardened store: symlinks (L-6)', { skip: process.platform === 'win32' ? 'symlinks need privileges' : false }, () => {
  it('refuses to store a symlinked file', async () => {
    const outside = path.join(trap, 'id_outside');
    fs.writeFileSync(outside, 'KEY MATERIAL');
    const link = path.join(ws, 'looks-normal.txt');
    fs.symlinkSync(outside, link);
    await assert.rejects(g.snapshot(link, 'KEY MATERIAL'), /symbolic link/);
    assert.equal(await g.getBaseline(link), undefined);
  });

  it('refuses a file reached through a symlinked directory that points outside', async () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-outside-'));
    fs.writeFileSync(path.join(outsideDir, 'creds.txt'), 'SECRET');
    fs.symlinkSync(outsideDir, path.join(ws, 'linked-dir'));
    await assert.rejects(g.snapshot(path.join(ws, 'linked-dir', 'creds.txt'), 'SECRET'), /outside the workspace/);
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  it('snapshotBatch skips symlinks but stores the rest', async () => {
    const outside = path.join(trap, 'batch-outside');
    fs.writeFileSync(outside, 'X');
    fs.symlinkSync(outside, path.join(ws, 'batch-link.txt'));
    fs.writeFileSync(path.join(ws, 'batch-real.txt'), 'real');
    await g.snapshotBatch([
      { filePath: path.join(ws, 'batch-link.txt'), content: 'X' },
      { filePath: path.join(ws, 'batch-real.txt'), content: 'real' },
    ]);
    assert.equal(await g.getBaseline(path.join(ws, 'batch-link.txt')), undefined);
    assert.equal(await g.getBaseline(path.join(ws, 'batch-real.txt')), 'real');
  });
});

describe('hardened store: content limits (L-3)', () => {
  it('snapshot refuses binary content', async () => {
    await assert.rejects(g.snapshot(path.join(ws, 'bin.dat'), 'a\u0000b'), /binary or oversized/);
    assert.equal(await g.getBaseline(path.join(ws, 'bin.dat')), undefined);
  });

  it('snapshot refuses content over the 5 MB cap', async () => {
    await assert.rejects(g.snapshot(path.join(ws, 'big.txt'), 'x'.repeat(5 * 1024 * 1024 + 1)), /binary or oversized/);
  });

  it('snapshotBatch skips binary content but stores the rest', async () => {
    await g.snapshotBatch([
      { filePath: path.join(ws, 'batch-bin.dat'), content: '\u0000' },
      { filePath: path.join(ws, 'batch-text.txt'), content: 'text' },
    ]);
    assert.equal(await g.getBaseline(path.join(ws, 'batch-bin.dat')), undefined);
    assert.equal(await g.getBaseline(path.join(ws, 'batch-text.txt')), 'text');
  });

  it('hash-object applies no filters even if the store config defines one', posixOnly, async () => {
    const before = markerHits();
    inspect(['config', 'filter.trap.clean', writeTrap('clean-filter')]);
    fs.writeFileSync(path.join(gitDir, 'info', 'attributes'), '* filter=trap\n');
    await g.snapshot(path.join(ws, 'filtered.txt'), 'unfiltered\n');
    assert.equal(await g.getBaseline(path.join(ws, 'filtered.txt')), 'unfiltered\n');
    assert.equal(markerHits(), before, 'the clean filter must not run');
  });
});
