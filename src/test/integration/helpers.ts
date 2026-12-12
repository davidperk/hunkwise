import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';

export function getWorkspaceRoot(): string {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) throw new Error('No workspace folder');
  return folders[0].uri.fsPath;
}

/** The baseline store: VS Code's per-workspace extension storage (never inside the workspace). */
export function storeDir(): string {
  const dir = getStateManager()?.dir;
  if (!dir) throw new Error('hunkwise storage dir unavailable');
  return dir;
}

/** Working directory for test-side git commands: the store's always-empty work tree. */
export function hunkwiseGitCwd(): string {
  const dir = path.join(storeDir(), 'worktree');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Same isolation the extension uses: no global/system config, no hooks, empty work tree. */
export function hunkwiseGitEnv(_root?: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: storeDir(),
    GIT_DIR: path.join(storeDir(), 'git'),
    GIT_WORK_TREE: path.join(storeDir(), 'worktree'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_LITERAL_PATHSPECS: '1',
    GIT_TERMINAL_PROMPT: '0',
    // Lets process-trace analysis tell test-helper git calls apart from the extension's own
    HUNKWISE_TEST_HELPER: '1',
  };
}

/** Workspace-relative paths with a baseline (the store's index is the source of truth). */
export function gitListTracked(root: string): string[] {
  try {
    const out = execFileSync('git', ['-c', 'core.fsmonitor=false', 'ls-files', '-z'], {
      cwd: hunkwiseGitCwd(),
      env: hunkwiseGitEnv(root),
      encoding: 'utf-8',
    });
    return out.split('\0').filter(Boolean);
  } catch {
    return [];
  }
}

export function gitGetBaseline(root: string, relPath: string): string | undefined {
  try {
    return execFileSync('git', ['-c', 'core.fsmonitor=false', 'cat-file', 'blob', `:0:${relPath}`], {
      cwd: hunkwiseGitCwd(),
      env: hunkwiseGitEnv(root),
      encoding: 'utf-8',
    });
  } catch {
    return undefined;
  }
}

export async function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export async function waitForCondition(fn: () => boolean, timeoutMs = 5000, intervalMs = 100): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return;
    await sleep(intervalMs);
  }
  throw new Error('Condition not met within timeout');
}

export async function enableHunkwise(): Promise<void> {
  await vscode.commands.executeCommand('hunkwise.enable');
  const gitDir = path.join(storeDir(), 'git');
  await waitForCondition(() => fs.existsSync(gitDir));
  await sleep(200);
}

export async function disableHunkwise(): Promise<void> {
  await vscode.commands.executeCommand('hunkwise.disable');
  await sleep(100);
}

export function writeFileExternally(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf-8');
}

export async function writeFileViaVSCode(filePath: string, content: string): Promise<void> {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const uri = vscode.Uri.file(filePath);
  await vscode.workspace.fs.writeFile(uri, Buffer.from(content, 'utf-8'));
}

export async function renameFileViaVSCode(oldUri: vscode.Uri, newUri: vscode.Uri): Promise<void> {
  const edit = new vscode.WorkspaceEdit();
  edit.renameFile(oldUri, newUri);
  const success = await vscode.workspace.applyEdit(edit);
  if (!success) throw new Error(`Failed to rename ${oldUri.fsPath} → ${newUri.fsPath}`);
}

export async function deleteFileViaVSCode(uri: vscode.Uri): Promise<void> {
  const edit = new vscode.WorkspaceEdit();
  edit.deleteFile(uri);
  const success = await vscode.workspace.applyEdit(edit);
  if (!success) throw new Error(`Failed to delete ${uri.fsPath}`);
}

/** Default settings, as a fresh install has them (mirrors DEFAULT_SETTINGS in hunkwiseGit.ts). */
function resetSettings(sm: any): void {
  if (!sm) return;
  sm.setIgnorePatterns(process.platform === 'darwin' ? ['.git', '.DS_Store'] : ['.git']);
  sm.setRespectGitignore(true);
  sm.setClearOnBranchSwitch(false);
  sm.setQuoteRotationInterval(30);
  sm.setUseDiffEditor(false);
  sm.setShowInlineDecorations(true);
}

export function cleanWorkspace(): void {
  // Settings live in memory too and are written back on the next enable: reset them so one
  // suite's settings never leak into the next (they would, even with settings.json deleted)
  resetSettings(getStateManager());
  const root = getWorkspaceRoot();
  for (const entry of fs.readdirSync(root)) {
    if (entry === '.vscode' || entry === '.gitkeep') continue;
    fs.rmSync(path.join(root, entry), { recursive: true, force: true });
  }
  // Reset the store (outside the workspace) and any legacy in-workspace store
  const dir = getStateManager()?.dir as string | undefined;
  for (const target of [
    ...(dir ? [path.join(dir, 'git'), path.join(dir, 'worktree'), path.join(dir, 'settings.json')] : []),
    path.join(root, '.vscode', 'hunkwise'),
  ]) {
    fs.rmSync(target, { recursive: true, force: true });
  }
}

export function getReviewPanel(): any {
  const ext = vscode.extensions.getExtension('molon.hunkwise');
  if (!ext || !ext.isActive) return undefined;
  const api = ext.exports;
  if (api && typeof api.getReviewPanel === 'function') {
    return api.getReviewPanel();
  }
  return undefined;
}

export function getStateManager(): any {
  const ext = vscode.extensions.getExtension('molon.hunkwise');
  if (!ext || !ext.isActive) return undefined;
  const api = ext.exports;
  if (api && typeof api.getStateManager === 'function') {
    return api.getStateManager();
  }
  return undefined;
}

export function getFileWatcher(): any {
  const ext = vscode.extensions.getExtension('molon.hunkwise');
  if (!ext || !ext.isActive) return undefined;
  const api = ext.exports;
  if (api && typeof api.getFileWatcher === 'function') {
    return api.getFileWatcher();
  }
  return undefined;
}
