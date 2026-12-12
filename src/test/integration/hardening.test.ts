import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import assert from 'assert';
import { execFileSync, spawn } from 'child_process';
import {
  getWorkspaceRoot, gitGetBaseline, gitListTracked, hunkwiseGitCwd, hunkwiseGitEnv, storeDir,
  sleep, waitForCondition, enableHunkwise, disableHunkwise,
  writeFileExternally, cleanWorkspace, getStateManager, getFileWatcher,
} from './helpers';
import { acceptFileByPath, discardAllFiles, discardFileByPath, discardHunk } from '../../commands';
import { computeHunks, hunkId } from '../../diffEngine';

// End-to-end checks for the security hardening (see SECURITY-HARDENING.md), run in a real
// extension host: symlink/FIFO/binary refusals, scoped Discard All, Trash for new files, store
// removal on Disable, and pruning of superseded baselines.

function token(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

/** Contents of every object in the store, loose or packed. */
function allStoreObjects(): string {
  try {
    return execFileSync('git', ['-c', 'core.fsmonitor=false', 'cat-file', '--batch-all-objects', '--batch'], {
      cwd: hunkwiseGitCwd(),
      env: hunkwiseGitEnv(),
      encoding: 'latin1',
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch {
    return '';
  }
}

/** Every regular file under `dir`, recursively. */
function walk(dir: string): string[] {
  const out: string[] = [];
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(full));
    else if (e.isFile()) out.push(full);
  }
  return out;
}

/**
 * Enable once the watcher has delivered the create events for files written just before. A create
 * event that arrives while Enable is still snapshotting makes hunkwise classify an existing file
 * as new (null baseline); that race is reported separately and is not what these tests check.
 */
async function settleThenEnable(files: string[]): Promise<void> {
  await sleep(1500);
  await enableHunkwise();
  await sleep(1000);
  const sm = getStateManager();
  for (const f of files) {
    assert.notStrictEqual(sm.getFile(f)?.baseline, null,
      `${path.basename(f)} was classified as a new file during Enable (enable/create-event race)`);
  }
}

/** Create `rel` with `base` before enable, then change it externally so it is pending. */
async function makePending(rel: string, base: string, changed: string): Promise<string> {
  const root = getWorkspaceRoot();
  const filePath = path.join(root, rel);
  writeFileExternally(filePath, base);
  await settleThenEnable([filePath]);
  await waitForCondition(() => gitGetBaseline(root, rel) === base, 5000);
  writeFileExternally(filePath, changed);
  const sm = getStateManager();
  await waitForCondition(() => sm.getFile(filePath)?.status === 'reviewing', 5000);
  return filePath;
}

suite('hunkwise hardening integration', function () {
  this.timeout(30000);

  setup(function () {
    cleanWorkspace();
  });

  teardown(async function () {
    try { await disableHunkwise(); } catch { /* ignore */ }
    cleanWorkspace();
  });

  // (a) ───────────────────────────────────────────────────────────────────────
  test('Discard refuses a pending file replaced by a symlink to a file outside the workspace', async () => {
    const root = getWorkspaceRoot();
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hunkwise-outside-'));
    const outsideFile = path.join(outsideDir, 'precious.txt');
    const outsideContent = `outside ${token()}\nline two\n`;
    fs.writeFileSync(outsideFile, outsideContent);
    try {
      const filePath = await makePending('linked.txt', 'base one\nbase two\n', 'changed one\nbase two\n');
      const sm = getStateManager();
      const fw = getFileWatcher();

      fs.unlinkSync(filePath);
      fs.symlinkSync(outsideFile, filePath);
      await sleep(1000);
      const state = sm.getFile(filePath);
      assert.ok(state, 'file should still be tracked after being replaced by a symlink');
      assert.strictEqual(state.baseline, 'base one\nbase two\n');

      await assert.rejects(
        () => discardFileByPath(sm, fw, filePath, () => {}),
        /symbolic link/,
        'discardFileByPath must refuse a symlink'
      );

      // Inline discard of a real hunk (computed from what the editor would show through the link)
      const hunks = computeHunks(state.baseline, fs.readFileSync(filePath, 'utf-8'));
      assert.ok(hunks.length > 0, 'there should be a hunk to discard');
      await discardHunk(sm, fw, filePath, hunkId(hunks[0]), () => {}, 'test');
      await sleep(500);

      assert.strictEqual(fs.readFileSync(outsideFile, 'utf-8'), outsideContent, 'outside file must be unchanged');
      assert.ok(fs.lstatSync(filePath).isSymbolicLink(), 'the link itself must be left in place');
      assert.strictEqual(fs.readlinkSync(filePath), outsideFile);
      assert.strictEqual(sm.getFile(filePath)?.status, 'reviewing', 'file must stay pending');
      assert.ok(!allStoreObjects().includes(outsideContent.split('\n')[0]), 'outside content must never be stored');
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  // (b) ───────────────────────────────────────────────────────────────────────
  test('Accept refuses a pending file replaced by a FIFO, without blocking', async function () {
    if (process.platform === 'win32') this.skip();
    const root = getWorkspaceRoot();
    const filePath = await makePending('fifo.txt', 'fifo base\n', 'fifo changed\n');
    const sm = getStateManager();

    fs.unlinkSync(filePath);
    execFileSync('mkfifo', [filePath]);
    // If Accept opened the FIFO it would block the extension host. This writer unblocks it after
    // 8 s so the run cannot hang; the elapsed time then shows the failure.
    const marker = `fifo-data-${token()}`;
    const writer = spawn('timeout', ['20', 'sh', '-c', 'sleep 8; printf "%s\\n" "$1" > "$2"', 'sh', marker, filePath], { stdio: 'ignore' });
    try {
      await sleep(500);
      const t0 = Date.now();
      acceptFileByPath(sm, filePath, () => {});
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 2000, `acceptFileByPath blocked for ${elapsed} ms on a FIFO`);

      assert.strictEqual(sm.getFile(filePath)?.status, 'reviewing', 'file must stay pending');
      assert.strictEqual(sm.getFile(filePath)?.baseline, 'fifo base\n', 'in-memory baseline unchanged');
      await sleep(3000);
      assert.strictEqual(gitGetBaseline(root, 'fifo.txt'), 'fifo base\n', 'stored baseline unchanged');
      assert.ok(fs.lstatSync(filePath).isFIFO(), 'FIFO left in place');
      assert.ok(!allStoreObjects().includes(marker), 'nothing from the FIFO is stored');
    } finally {
      writer.kill('SIGKILL');
      try { fs.unlinkSync(filePath); } catch { /* ignore */ }
    }
  });

  test('Accept refuses a pending file whose content became binary', async () => {
    const root = getWorkspaceRoot();
    const filePath = await makePending('bin.txt', 'bin base\n', 'bin changed\n');
    const sm = getStateManager();

    const marker = `BINMARK${token()}`;
    fs.writeFileSync(filePath, Buffer.concat([Buffer.from(marker + '\n'), Buffer.from([0, 1, 2, 0, 255, 0]), Buffer.from('tail\n')]));
    await sleep(1000);
    assert.ok(sm.getFile(filePath), 'file should still be tracked after becoming binary');

    acceptFileByPath(sm, filePath, () => {});
    await sleep(3000);

    assert.strictEqual(sm.getFile(filePath)?.status, 'reviewing', 'file must stay pending');
    assert.strictEqual(sm.getFile(filePath)?.baseline, 'bin base\n', 'in-memory baseline unchanged');
    assert.strictEqual(gitGetBaseline(root, 'bin.txt'), 'bin base\n', 'stored baseline unchanged');
    assert.ok(!allStoreObjects().includes(marker), 'binary content is never stored');
  });

  // (c) ───────────────────────────────────────────────────────────────────────
  test('discardAllFiles with a confirmed list leaves other pending files untouched', async () => {
    const root = getWorkspaceRoot();
    const files = ['one.txt', 'two.txt', 'three.txt'].map(n => path.join(root, n));
    for (const f of files) writeFileExternally(f, `base ${path.basename(f)}\n`);
    await settleThenEnable(files);
    await waitForCondition(() => files.every(f => gitGetBaseline(root, path.basename(f)) !== undefined), 5000);

    for (const f of files) writeFileExternally(f, `changed ${path.basename(f)}\n`);
    const sm = getStateManager();
    const fw = getFileWatcher();
    await waitForCondition(() => files.every(f => sm.getFile(f)?.status === 'reviewing'), 5000);

    await discardAllFiles(sm, fw, () => {}, [files[0]]);
    await sleep(500);

    assert.strictEqual(fs.readFileSync(files[0], 'utf-8'), 'base one.txt\n', 'confirmed file restored');
    assert.notStrictEqual(sm.getFile(files[0])?.status, 'reviewing', 'confirmed file no longer pending');
    for (const f of files.slice(1)) {
      assert.strictEqual(fs.readFileSync(f, 'utf-8'), `changed ${path.basename(f)}\n`, `${path.basename(f)} untouched on disk`);
      assert.strictEqual(sm.getFile(f)?.status, 'reviewing', `${path.basename(f)} still pending`);
    }
  });

  // (d) ───────────────────────────────────────────────────────────────────────
  test('inline discardHunk on a new file moves it, intact, to the Trash', async function () {
    const root = getWorkspaceRoot();
    await enableHunkwise();
    const name = `new-trash-${token()}.txt`;
    const filePath = path.join(root, name);
    const content = `first ${token()}\nsecond line\nthird line\n`;
    writeFileExternally(filePath, content);
    const sm = getStateManager();
    const fw = getFileWatcher();
    await waitForCondition(() => sm.getFile(filePath)?.status === 'reviewing', 5000);
    assert.strictEqual(sm.getFile(filePath)?.baseline, null, 'should be a new (null-baseline) file');

    const hunks = computeHunks(null, content);
    assert.strictEqual(hunks.length, 1);
    await discardHunk(sm, fw, filePath, hunkId(hunks[0]), () => {}, 'test');
    await sleep(500);

    assert.ok(!fs.existsSync(filePath), 'new file must be removed from the workspace');
    assert.strictEqual(sm.getFile(filePath), undefined, 'new file no longer tracked');

    // Look for the trashed copy: the home Trash, or a per-volume .Trash-<uid> on the way up.
    const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
    const candidates = [path.join(os.homedir(), '.local', 'share', 'Trash', 'files')];
    for (let d = path.dirname(root); ; d = path.dirname(d)) {
      candidates.push(path.join(d, `.Trash-${uid}`, 'files'));
      if (path.dirname(d) === d) break;
    }
    const existing = candidates.filter(c => fs.existsSync(c));
    console.log(`    [trash] candidates present: ${existing.join(', ') || '(none)'}`);
    if (existing.length === 0) {
      console.log('    [trash] NOT TESTABLE: no freedesktop Trash directory exists after the move');
      this.skip();
    }
    const stem = name.replace(/\.txt$/, '');
    const trashed = existing
      .flatMap(dir => fs.readdirSync(dir).filter(f => f.startsWith(stem)).map(f => path.join(dir, f)));
    console.log(`    [trash] trashed copies: ${trashed.join(', ') || '(none)'}`);
    assert.ok(trashed.length > 0, 'a trashed copy should exist');
    assert.ok(trashed.some(t => fs.readFileSync(t, 'utf-8') === content), 'trashed copy must keep its full content');
    for (const t of trashed) {
      fs.rmSync(t, { force: true });
      const info = path.join(path.dirname(path.dirname(t)), 'info', `${path.basename(t)}.trashinfo`);
      fs.rmSync(info, { force: true });
    }
  });

  // (e) ───────────────────────────────────────────────────────────────────────
  test('Disable removes the store git directory', async () => {
    const root = getWorkspaceRoot();
    writeFileExternally(path.join(root, 'keep.txt'), 'keep\n');
    await enableHunkwise();
    await waitForCondition(() => gitListTracked(root).includes('keep.txt'), 5000);
    const gitDir = path.join(storeDir(), 'git');
    assert.ok(fs.existsSync(gitDir), 'store exists while enabled');

    await vscode.commands.executeCommand('hunkwise.disable');
    await sleep(500);
    assert.ok(!fs.existsSync(gitDir), `store git dir must be gone after Disable: ${gitDir}`);
  });

  // (f) ───────────────────────────────────────────────────────────────────────
  test('superseded baseline text is pruned from the store after Accept', async () => {
    const root = getWorkspaceRoot();
    const secret = `OLDBASELINE-${token()}`;
    const filePath = await makePending('rotated.txt', `${secret}\n`, 'new content\n');
    const sm = getStateManager();
    const dir = storeDir();
    assert.ok(allStoreObjects().includes(secret), 'old baseline present before accept (sanity)');

    acceptFileByPath(sm, filePath, () => {});
    await waitForCondition(() => gitGetBaseline(root, 'rotated.txt') === 'new content\n', 5000);

    let objects = '';
    try {
      await waitForCondition(() => !(objects = allStoreObjects()).includes(secret), 10000, 500);
    } catch { /* asserted below */ }
    assert.ok(!objects.includes(secret), 'old baseline text must not remain in any store object');
    const plain = walk(dir).filter(f => fs.readFileSync(f).includes(secret));
    assert.deepStrictEqual(plain, [], 'old baseline text must not appear in plain text in any store file');
  });
});
