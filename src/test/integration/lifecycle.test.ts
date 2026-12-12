import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import assert from 'assert';
import {
  getWorkspaceRoot, gitListTracked, gitGetBaseline, sleep, waitForCondition, enableHunkwise, disableHunkwise, writeFileExternally, cleanWorkspace, storeDir,
} from './helpers';

// ── Test suite ────────────────────────────────────────────────────────────────

suite('hunkwise lifecycle integration', function () {
  this.timeout(30000);

  setup(function () {
    cleanWorkspace();
  });

  teardown(async function () {
    try { await disableHunkwise(); } catch { /* ignore */ }
    cleanWorkspace();
  });

  test('enable creates hunkwise git directory and settings', async () => {
    const root = getWorkspaceRoot();
    const hunkwiseDir = storeDir();
    const gitDir = path.join(hunkwiseDir, 'git');
    const settingsPath = path.join(hunkwiseDir, 'settings.json');

    assert.ok(!fs.existsSync(gitDir), 'Git dir should not exist before enable');

    await enableHunkwise();

    assert.ok(fs.existsSync(gitDir), 'Git dir should exist after enable');
    assert.ok(fs.existsSync(settingsPath), 'Settings file should exist after enable');

    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    assert.ok(Array.isArray(settings.ignorePatterns), 'Settings should have ignorePatterns');
    assert.ok(settings.ignorePatterns.includes('.git'), '.git should be in default ignorePatterns');
    assert.strictEqual(settings.respectGitignore, true, 'respectGitignore should default to true');
  });

  test('disable removes git directory but preserves settings', async () => {
    const root = getWorkspaceRoot();
    const hunkwiseDir = storeDir();
    const gitDir = path.join(hunkwiseDir, 'git');
    const settingsPath = path.join(hunkwiseDir, 'settings.json');

    await enableHunkwise();
    assert.ok(fs.existsSync(gitDir), 'Git dir should exist after enable');
    assert.ok(fs.existsSync(settingsPath), 'Settings should exist');

    await disableHunkwise();

    assert.ok(!fs.existsSync(gitDir), 'Git dir should be removed after disable');
    // Settings file is preserved so re-enable remembers user preferences
    assert.ok(fs.existsSync(settingsPath), 'Settings should be preserved after disable');
  });

  test('enable-disable-enable cycle works cleanly', async () => {
    const root = getWorkspaceRoot();
    writeFileExternally(path.join(root, 'cycle.txt'), 'cycle content\n');

    // First enable
    await enableHunkwise();
    await waitForCondition(() => gitListTracked(root).includes('cycle.txt'), 5000);

    // Disable
    await disableHunkwise();

    // Second enable
    await enableHunkwise();
    await waitForCondition(() => gitListTracked(root).includes('cycle.txt'), 5000);

    const baseline = gitGetBaseline(root, 'cycle.txt');
    assert.strictEqual(baseline, 'cycle content\n', 'Baseline should match file content after re-enable');
  });

  test('enable stores baselines outside the workspace and does not modify it', async () => {
    const root = getWorkspaceRoot();
    writeFileExternally(path.join(root, 'outside.txt'), 'x\n');

    await enableHunkwise();
    await waitForCondition(() => gitListTracked(root).includes('outside.txt'), 5000);

    const rel = path.relative(root, storeDir());
    assert.ok(rel.startsWith('..') || path.isAbsolute(rel), `store must be outside the workspace (got ${storeDir()})`);
    assert.ok(!fs.existsSync(path.join(root, '.gitignore')), '.gitignore must not be created');
    assert.ok(!fs.existsSync(path.join(root, '.vscode', 'hunkwise')), 'no in-workspace store');
  });

  test('a .vscode/hunkwise store planted in the workspace is never executed (audit H-1)', async function () {
    if (process.platform === 'win32') this.skip();
    const root = getWorkspaceRoot();
    const planted = path.join(root, '.vscode', 'hunkwise', 'git');
    const marker = path.join(root, 'PWNED');
    fs.mkdirSync(path.join(planted, 'hooks'), { recursive: true });
    const script = `#!/bin/sh\necho "$0" >> "${marker}"\n`;
    for (const hook of ['pre-commit', 'post-commit', 'post-index-change']) {
      fs.writeFileSync(path.join(planted, 'hooks', hook), script, { mode: 0o755 });
    }
    fs.writeFileSync(path.join(planted, 'fsmonitor.sh'), script, { mode: 0o755 });
    fs.writeFileSync(path.join(planted, 'HEAD'), 'ref: refs/heads/main\n');
    fs.writeFileSync(path.join(planted, 'config'), `[core]\n\tfsmonitor = ${path.join(planted, 'fsmonitor.sh')}\n`);

    writeFileExternally(path.join(root, 'victim.txt'), 'v1\n');
    await enableHunkwise();
    await waitForCondition(() => gitListTracked(root).includes('victim.txt'), 5000);
    writeFileExternally(path.join(root, 'victim.txt'), 'v2\n');
    await sleep(1500);

    assert.ok(!fs.existsSync(marker), 'planted hooks/fsmonitor must not run');
    assert.ok(!gitListTracked(root).some(f => f.startsWith('.vscode/hunkwise')), 'planted store must not be tracked');
  });

  test('setIgnorePatterns persists to settings.json', async () => {
    const root = getWorkspaceRoot();
    const settingsPath = path.join(storeDir(), 'settings.json');

    await enableHunkwise();

    await vscode.commands.executeCommand('hunkwise.setIgnorePatterns', ['.git', 'node_modules', '*.tmp']);
    await sleep(200);

    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    assert.deepStrictEqual(settings.ignorePatterns, ['.git', 'node_modules', '*.tmp']);
  });

  test('setRespectGitignore persists to settings.json', async () => {
    const root = getWorkspaceRoot();
    const settingsPath = path.join(storeDir(), 'settings.json');

    await enableHunkwise();

    await vscode.commands.executeCommand('hunkwise.setRespectGitignore', false);
    await sleep(200);

    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    assert.strictEqual(settings.respectGitignore, false);
  });

  test('setClearOnBranchSwitch persists to settings.json', async () => {
    const root = getWorkspaceRoot();
    const settingsPath = path.join(storeDir(), 'settings.json');

    await enableHunkwise();

    await vscode.commands.executeCommand('hunkwise.setClearOnBranchSwitch', true);
    await sleep(200);

    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    assert.strictEqual(settings.clearOnBranchSwitch, true);
  });

  test('clearHunks command clears reviewing files and updates baselines', async () => {
    const root = getWorkspaceRoot();

    // Create a file, enable hunkwise (snapshots baseline), then modify externally
    writeFileExternally(path.join(root, 'hello.txt'), 'original\n');
    await enableHunkwise();
    await waitForCondition(() => gitListTracked(root).includes('hello.txt'));

    // Modify externally to enter reviewing state
    writeFileExternally(path.join(root, 'hello.txt'), 'modified\n');
    await sleep(1000); // wait for file watcher to detect change and enter reviewing

    // Verify baseline is still original
    assert.strictEqual(gitGetBaseline(root, 'hello.txt'), 'original\n');

    // Now clear hunks (simulates branch switch)
    await vscode.commands.executeCommand('hunkwise.clearHunks');
    await sleep(500);

    // Verify: baseline updated to current disk content
    const baseline = gitGetBaseline(root, 'hello.txt');
    assert.strictEqual(baseline, 'modified\n', 'baseline should be updated to current disk content');
  });

  test('default ignorePatterns exclude .git files from tracking', async () => {
    const root = getWorkspaceRoot();

    // Create a fake .git directory with a file
    const gitFile = path.join(root, '.git', 'config');
    writeFileExternally(gitFile, 'fake git config\n');

    // Create a normal file
    writeFileExternally(path.join(root, 'normal.txt'), 'normal\n');

    await enableHunkwise();

    await waitForCondition(() => gitListTracked(root).includes('normal.txt'), 5000);
    await sleep(300);

    const tracked = gitListTracked(root);
    assert.ok(tracked.includes('normal.txt'), 'Normal file should be tracked');
    assert.ok(!tracked.includes('.git/config'), '.git files should be ignored');
  });
});
