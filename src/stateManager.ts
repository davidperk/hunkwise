import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { FileState } from './types';
import { HunkwiseGit } from './hunkwiseGit';
import { log } from './log';
import { normalizePath } from './pathNormalize';
import { isTrackableFile, readTrackable } from './trackable';

const DEFAULT_IGNORE_PATTERNS = process.platform === 'darwin' ? ['.git', '.DS_Store'] : ['.git'];

/** Format a list of absolute paths for logging: show relative paths, max 20. */
function logFileList(files: string[], rootPath: string | undefined): string {
  const rel = files.map(fp => rootPath ? path.relative(rootPath, fp) : fp);
  const shown = rel.slice(0, 20);
  const suffix = rel.length > 20 ? ` … and ${rel.length - 20} more` : '';
  return shown.join(', ') + suffix;
}

export class StateManager {
  // In-memory cache — rebuilt from git on load(), updated synchronously on mutations
  private state: Map<string, FileState> = new Map();
  /** Private per-workspace storage (context.storageUri) — never inside the workspace. */
  private hunkwiseDir: string | undefined;
  private workspaceRoot: string | undefined;
  private pruneTimer: NodeJS.Timeout | undefined;
  private lastErrorShown = 0;
  private _enabled: boolean = false;
  private _ignorePatterns: string[] = [...DEFAULT_IGNORE_PATTERNS];
  private _respectGitignore: boolean = true;
  private _clearOnBranchSwitch: boolean = false;
  private _quoteRotationInterval: number = 30;
  private _useDiffEditor: boolean = false;
  private _showInlineDecorations: boolean = true;
  private _git: HunkwiseGit | undefined;

  // Serial queue: git ops run one at a time; flush() awaits the tail
  private gitQueue: Promise<void> = Promise.resolve();

  // Optional callback invoked when a git failure causes an in-memory rollback
  // (e.g. exitReviewing snapshot fails and reviewing state is restored).
  // Set by the extension to trigger UI refresh after unexpected state restoration.
  onRollback: (() => void) | undefined;

  constructor(storageDir: string | undefined) {
    const workspaceFolders = vscode.workspace.workspaceFolders;
    if (workspaceFolders && workspaceFolders.length > 0 && storageDir) {
      this.workspaceRoot = workspaceFolders[0].uri.fsPath;
      this.hunkwiseDir = storageDir;
    }
  }

  /**
   * Log a git failure and tell the user (at most once a minute). Upstream swallowed these, which
   * left review coverage silently incomplete (audit L-5).
   */
  private reportGitError(what: string, err: unknown): void {
    log(`git error (${what}): ${err}`);
    const now = Date.now();
    if (now - this.lastErrorShown < 60_000) return;
    this.lastErrorShown = now;
    void vscode.window.showErrorMessage(
      `hunkwise: failed to update stored baselines (${what}). Review state may be incomplete — see Output › Hunkwise.`
    );
  }

  /**
   * Queue a prune of unreferenced objects so superseded or removed baselines do not stay
   * recoverable from the store (audit M-1). Debounced, and always run inside gitQueue.
   */
  private schedulePrune(): void {
    if (this.pruneTimer || !this._git) return;
    this.pruneTimer = setTimeout(() => {
      this.pruneTimer = undefined;
      const g = this._git;
      if (!g) return;
      this.gitQueue = this.gitQueue.then(() => g.prune()).catch(err => this.reportGitError('prune', err));
    }, 2000);
  }

  // ── accessors ─────────────────────────────────────────────────────────────

  get enabled(): boolean { return this._enabled; }
  get ignorePatterns(): string[] { return this._ignorePatterns; }
  get respectGitignore(): boolean { return this._respectGitignore; }
  get clearOnBranchSwitch(): boolean { return this._clearOnBranchSwitch; }
  get quoteRotationInterval(): number { return this._quoteRotationInterval; }
  get useDiffEditor(): boolean { return this._useDiffEditor; }
  get showInlineDecorations(): boolean { return this._showInlineDecorations; }
  get dir(): string | undefined { return this.hunkwiseDir; }
  /** Location of the upstream (<= 0.0.29) in-workspace store; ignored and never read. */
  get legacyWorkspaceDir(): string | undefined {
    return this.workspaceRoot ? path.join(this.workspaceRoot, '.vscode', 'hunkwise') : undefined;
  }
  get git(): HunkwiseGit | undefined { return this._git; }

  /**
   * Walk workspace and collect files that exist on disk but are not tracked in git.
   * These are externally created new files that should be shown with null baseline.
   */
  private async collectUntrackedFiles(
    trackedSet: Set<string>,
    shouldIgnore?: (filePath: string, isDirectory?: boolean) => boolean
  ): Promise<string[]> {
    if (!this.workspaceRoot) return [];
    const root = this.workspaceRoot;
    const collect = async (dir: string): Promise<string[]> => {
      let results: string[] = [];
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        return results;
      }
      for (const entry of entries) {
        const full = normalizePath(path.join(dir, entry.name));
        const isDir = entry.isDirectory();
        if (shouldIgnore?.(full, isDir)) continue;
        if (isDir) {
          const nested = await collect(full);
          if (nested.length) results.push(...nested);
        } else if (entry.isFile() && !trackedSet.has(full)) {
          // Skip unreadable, binary and oversized files: they are never tracked, so they must
          // not be reported (and offered for deletion) as new files either.
          if (await isTrackableFile(full)) results.push(full);
        }
      }
      return results;
    };
    return collect(root);
  }

  // ── init / load ───────────────────────────────────────────────────────────

  private ensureGit(): HunkwiseGit | undefined {
    if (!this.hunkwiseDir || !this.workspaceRoot) return undefined;
    if (!this._git) {
      this._git = new HunkwiseGit(this.hunkwiseDir, this.workspaceRoot, log);
    }
    return this._git;
  }

  /**
   * Load persistent state from settings.json + git repo.
   * Must be called once at activation. Async because reading baselines
   * from git requires exec calls.
   */
  async load(shouldIgnore?: (filePath: string, isDirectory?: boolean) => boolean): Promise<void> {
    const g = this.ensureGit();
    if (!g) return;

    // Enabled state: the store exists in this workspace's private extension storage. A
    // .vscode/hunkwise directory inside the workspace (upstream layout) is never consulted.
    const gitDir = path.join(this.hunkwiseDir!, 'git');
    if (!fs.existsSync(gitDir)) return;

    this._enabled = true;
    const settings = g.loadSettings();
    this._ignorePatterns = settings.ignorePatterns;
    this._respectGitignore = settings.respectGitignore;
    this._clearOnBranchSwitch = settings.clearOnBranchSwitch;
    this._quoteRotationInterval = settings.quoteRotationInterval;
    this._useDiffEditor = settings.useDiffEditor;
    this._showInlineDecorations = settings.showInlineDecorations;

    // Initialize git (idempotent) then restore in-memory state from the index
    await g.initGit();
    let tracked: string[];
    try {
      tracked = await g.listTrackedFiles();
    } catch (err) {
      // Never treat an unreadable store as "nothing tracked": that would mark every file in the
      // workspace as new, one Discard click away from deletion (audit M-2/M-3).
      this.reportGitError('reading baselines', err);
      return;
    }
    const ignored: string[] = [];
    const skippedNoBaseline: string[] = [];
    const reviewing: string[] = [];
    const idle: string[] = [];
    await Promise.all(tracked.map(async filePath => {
      if (shouldIgnore?.(filePath)) {
        ignored.push(filePath);
        return;
      }
      const baseline = await g.getBaseline(filePath);
      if (baseline === undefined) {
        skippedNoBaseline.push(filePath);
        return;
      }
      // Compare baseline with current disk content — enter reviewing if there's a real diff
      // or if the file has been deleted (so the user can restore it via discard).
      // Use a single readFile call to avoid TOCTOU race (existsSync + readFile).
      let diskContent: string | undefined;
      let fileDeleted = false;
      try {
        diskContent = await fs.promises.readFile(filePath, 'utf-8');
      } catch (err: any) {
        if (err?.code === 'ENOENT') { fileDeleted = true; } // file doesn't exist
        // other errors (e.g. permissions) → diskContent stays undefined, treat as idle
      }
      if (fileDeleted || (diskContent !== undefined && diskContent !== baseline)) {
        this.state.set(filePath, { status: 'reviewing', baseline });
        reviewing.push(filePath);
      } else {
        idle.push(filePath);
      }
    }));
    if (skippedNoBaseline.length > 0) {
      log(`load: skipped ${skippedNoBaseline.length} file(s) with no baseline in index: ${logFileList(skippedNoBaseline, this.workspaceRoot)}`);
    }
    if (reviewing.length > 0) {
      log(`load: ${reviewing.length} file(s) have diffs: ${logFileList(reviewing, this.workspaceRoot)}`);
    }
    if (idle.length > 0) {
      log(`load: ${idle.length} file(s) unchanged, baseline preserved`);
    }
    // Clean up stale ignored entries from the git repo
    if (ignored.length > 0) {
      log(`load: removing ${ignored.length} ignored file(s) from git: ${logFileList(ignored, this.workspaceRoot)}`);
      this.gitQueue = this.gitQueue.then(() => g.removeFileBatch(ignored)).catch(err => this.reportGitError('removing ignored files', err));
      this.schedulePrune();
    }

    // Detect files on disk not tracked in git — these are externally created new files
    const trackedSet = new Set(tracked);
    const untrackedFiles = await this.collectUntrackedFiles(trackedSet, shouldIgnore);
    if (untrackedFiles.length > 0) {
      log(`load: ${untrackedFiles.length} untracked new file(s): ${logFileList(untrackedFiles, this.workspaceRoot)}`);
      for (const fp of untrackedFiles) {
        this.state.set(fp, { status: 'reviewing', baseline: null });
      }
    }
  }

  /**
   * Rebuild in-memory state from git baselines, comparing with the current state.
   * Logs a diff report showing what changed.
   */
  rebuildState(shouldIgnore?: (filePath: string, isDirectory?: boolean) => boolean): Promise<void> {
    return this.whileBusy(() => this.rebuildStateNow(shouldIgnore));
  }

  private async rebuildStateNow(shouldIgnore?: (filePath: string, isDirectory?: boolean) => boolean): Promise<void> {
    const g = this._git;
    if (!g || !this._enabled) {
      log('rebuildState: not enabled or no git, skip');
      return;
    }

    log('rebuildState: begin');

    // Wait for pending git operations to complete before reading
    await this.gitQueue;

    // Snapshot old state for comparison
    const oldState = new Map<string, FileState>();
    for (const [fp, fs] of this.state) {
      oldState.set(fp, { ...fs });
    }

    // Rebuild: reload from git (same logic as load, but parallelized). List first so a read
    // failure leaves the current state untouched.
    await g.initGit();
    const tracked = await g.listTrackedFiles();
    this.state.clear();
    const filtered = tracked.filter(fp => !shouldIgnore?.(fp));
    await Promise.all(filtered.map(async filePath => {
      const baseline = await g.getBaseline(filePath);
      if (baseline === undefined) return;
      let diskContent: string | undefined;
      let fileDeleted = false;
      try {
        diskContent = await fs.promises.readFile(filePath, 'utf-8');
      } catch (err: any) {
        if (err?.code === 'ENOENT') { fileDeleted = true; }
      }
      if (fileDeleted || (diskContent !== undefined && diskContent !== baseline)) {
        this.state.set(filePath, { status: 'reviewing', baseline });
      }
    }));

    // Detect files on disk not tracked in git — these are externally created new files
    const trackedSet = new Set(tracked);
    const untrackedFiles = await this.collectUntrackedFiles(trackedSet, shouldIgnore);
    for (const fp of untrackedFiles) {
      this.state.set(fp, { status: 'reviewing', baseline: null });
    }

    // Compare old vs new state
    const added: string[] = [];
    const removed: string[] = [];
    const baselineChanged: string[] = [];
    const statusChanged: string[] = [];

    const rootPath = this.workspaceRoot;
    const rel = (fp: string) => rootPath ? path.relative(rootPath, fp) : fp;

    for (const [fp, newFs] of this.state) {
      const oldFs = oldState.get(fp);
      if (!oldFs) {
        added.push(rel(fp));
      } else {
        if (oldFs.baseline !== newFs.baseline) baselineChanged.push(rel(fp));
        if (oldFs.status !== newFs.status) statusChanged.push(rel(fp));
      }
    }
    for (const fp of oldState.keys()) {
      if (!this.state.has(fp)) removed.push(rel(fp));
    }

    if (added.length === 0 && removed.length === 0 && baselineChanged.length === 0 && statusChanged.length === 0) {
      log('rebuildState: no differences found — memory state matches git');
    } else {
      log(`rebuildState: differences found:`);
      if (added.length > 0) log(`  added (found in git or on disk but was missing from memory): ${added.join(', ')}`);
      if (removed.length > 0) log(`  removed (in memory but not in git/disk): ${removed.join(', ')}`);
      if (baselineChanged.length > 0) log(`  baseline changed: ${baselineChanged.join(', ')}`);
      if (statusChanged.length > 0) log(`  status changed: ${statusChanged.join(', ')}`);
    }

    log(`rebuildState: done — ${this.state.size} file(s) in reviewing state`);
  }

  // ── file state ────────────────────────────────────────────────────────────

  getFile(filePath: string): FileState | undefined {
    return this.state.get(normalizePath(filePath));
  }

  setFile(filePath: string, state: FileState, skipSnapshot?: boolean): void {
    filePath = normalizePath(filePath);
    // Clone old state so callers mutating the FileState object don't corrupt the rollback snapshot
    const oldState = this.state.has(filePath) ? { ...this.state.get(filePath)! } : undefined;
    this.state.set(filePath, state);
    if (!skipSnapshot && this._git && state.baseline !== null) {
      const g = this._git;
      const baseline = state.baseline;
      this.gitQueue = this.gitQueue.then(() => g.snapshot(filePath, baseline)).catch(err => {
        this.reportGitError('saving baseline', err);
        // Only rollback if this exact state object is still current (no newer operation has updated it)
        if (this.state.get(filePath) === state) {
          if (oldState) { this.state.set(filePath, oldState); } else { this.state.delete(filePath); }
          this.onRollback?.();
        }
      });
      this.schedulePrune();
    }
  }

  removeFile(filePath: string): void {
    filePath = normalizePath(filePath);
    // Clone old state so the rollback has an independent snapshot
    const oldState = this.state.has(filePath) ? { ...this.state.get(filePath)! } : undefined;
    this.state.delete(filePath);
    // Skip git removal only when we know the file had a null baseline (never stored in git).
    // If oldState is undefined (idle file, not in map) or has a real baseline, queue the removal.
    if (this._git && !(oldState !== undefined && oldState.baseline === null)) {
      const g = this._git;
      this.gitQueue = this.gitQueue.then(() => g.removeFile(filePath)).catch(err => {
        this.reportGitError('removing baseline', err);
        // Only rollback if no newer operation has re-added the entry
        if (!this.state.has(filePath) && oldState) {
          this.state.set(filePath, { ...oldState });
          this.onRollback?.();
        }
      });
      this.schedulePrune();
    }
  }

  renameFile(oldFilePath: string, newFilePath: string): void {
    oldFilePath = normalizePath(oldFilePath);
    newFilePath = normalizePath(newFilePath);

    // Handle both single-file and directory renames in in-memory state.
    // For a directory rename, migrate all entries under the old prefix.
    const oldPrefix = oldFilePath + path.sep;
    let hasDirChildren = false;
    const fileState = this.state.get(oldFilePath);
    if (fileState) {
      // Exact match — single file rename
      this.state.delete(oldFilePath);
      this.state.set(newFilePath, fileState);
    }
    // Also check for directory children (entries whose path starts with oldFilePath + sep)
    for (const [fp, childState] of [...this.state.entries()]) {
      if (fp.startsWith(oldPrefix)) {
        this.state.delete(fp);
        const newFp = newFilePath + fp.slice(oldFilePath.length);
        this.state.set(newFp, childState);
        hasDirChildren = true;
      }
    }

    // Skip git rename only when we know it was a single file with null baseline (never stored in git).
    // For directories or idle files (not in map), always queue — git may have baselines.
    const skipGit = fileState && fileState.baseline === null && !hasDirChildren;
    if (this._git && !skipGit) {
      const g = this._git;
      this.gitQueue = this.gitQueue.then(() => g.renameFile(oldFilePath, newFilePath)).catch(err => {
        // Do not rollback in-memory path mapping: the file has already been renamed on disk,
        // so reverting to oldFilePath would desync state/UI from the filesystem.
        this.reportGitError('renaming baseline', err);
      });
    }
  }

  /**
   * Snapshot a file's content as baseline via the git queue (serialized).
   * Use this instead of calling git.snapshot() directly to avoid concurrent git ops.
   */
  snapshotFile(filePath: string, content: string): void {
    if (this._git) {
      const g = this._git;
      this.gitQueue = this.gitQueue.then(() => g.snapshot(filePath, content)).catch(err => this.reportGitError('saving baseline', err));
      this.schedulePrune();
    }
  }

  getAllFiles(): ReadonlyMap<string, FileState> {
    return this.state;
  }

  isReviewing(filePath: string): boolean {
    return this.state.get(normalizePath(filePath))?.status === 'reviewing';
  }

  /**
   * Exit reviewing state without removing the file from git.
   * If newBaseline is provided as a non-null string, update the baseline in git (e.g. after accept).
   * If omitted or explicitly null, do not snapshot or update the git baseline; the existing baseline
   * is assumed to already be correct (e.g. hunks resolved to 0, or discard).
   */
  exitReviewing(filePath: string, newBaseline?: string | null): void {
    filePath = normalizePath(filePath);
    const oldState = this.state.has(filePath) ? { ...this.state.get(filePath)! } : undefined;
    this.state.delete(filePath);
    if (newBaseline !== undefined && newBaseline !== null) {
      if (this._git) {
        const g = this._git;
        const baseline = newBaseline;
        this.gitQueue = this.gitQueue.then(() => g.snapshot(filePath, baseline)).then(() => {
          log(`baseline stored: ${path.basename(filePath)}`);
        }).catch(err => {
          log(`git queue error (exitReviewing rollback): ${err}`);
          this.lastErrorShown = Date.now(); // the specific message below replaces the generic one
          // Restore reviewing state so the user can retry rather than silently getting a stale baseline
          if (!this.state.has(filePath) && oldState) {
            this.state.set(filePath, { ...oldState });
            this.onRollback?.();
            void vscode.window.showErrorMessage(
              `Failed to update review baseline for ${path.basename(filePath)}. The file has been kept in reviewing so you can retry.`
            );
          }
        });
        this.schedulePrune();
      }
    }
  }


  // ── settings ──────────────────────────────────────────────────────────────

  /**
   * Settles once every in-progress bulk operation (initial snapshot on enable, ignore sync,
   * rebuild) has finished. File-event handlers wait on this before classifying a file: during
   * the initial snapshot an existing file has no baseline yet and would be mistaken for a new
   * one (a later Discard would then move a real file to the Trash).
   */
  whenSettled(): Promise<void> {
    return this.busy;
  }

  /** Run a bulk operation; whenSettled() waits for it. Errors still reach the caller. */
  whileBusy<T>(fn: () => Promise<T>): Promise<T> {
    const run = fn();
    const prev = this.busy;
    this.busy = Promise.all([prev, run.then(() => undefined, () => undefined)]).then(() => undefined);
    return run;
  }

  private busy: Promise<void> = Promise.resolve();

  async setEnabled(value: boolean): Promise<void> {
    this._enabled = value;
    if (value) {
      const g = this.ensureGit();
      if (!g) return;
      await g.initGit();
      const merged = g.mergeDefaultSettings(this.currentSettings());
      this._ignorePatterns = merged.ignorePatterns;
      this._respectGitignore = merged.respectGitignore;
      this._clearOnBranchSwitch = merged.clearOnBranchSwitch;
      this._quoteRotationInterval = merged.quoteRotationInterval;
      this._useDiffEditor = merged.useDiffEditor;
      this._showInlineDecorations = merged.showInlineDecorations;
    } else {
      if (this.pruneTimer) { clearTimeout(this.pruneTimer); this.pruneTimer = undefined; }
      this.state.clear();
      // Let queued writes finish before deleting the store underneath them
      await this.gitQueue;
      this._git?.destroyGit();
      this._git = undefined;
      this.gitQueue = Promise.resolve();
    }
  }

  /**
   * Snapshot all current workspace files into hunkwise git as baselines.
   * Only snapshots files that don't already have a baseline recorded.
   * Should be called once after enable.
   */
  async snapshotWorkspace(shouldIgnore: (filePath: string, isDirectory?: boolean) => boolean): Promise<void> {
    const g = this._git;
    if (!g || !this.workspaceRoot) return;

    const collect = async (dir: string): Promise<string[]> => {
      let results: string[] = [];
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        return results;
      }
      for (const entry of entries) {
        const full = normalizePath(path.join(dir, entry.name));
        const isDir = entry.isDirectory();
        if (shouldIgnore(full, isDir)) continue;
        if (isDir) {
          results = results.concat(await collect(full));
        } else if (entry.isFile()) {
          results.push(full);
        }
      }
      return results;
    };

    const filePaths = await collect(this.workspaceRoot);
    const batch: { filePath: string; content: string }[] = [];
    await Promise.all(filePaths.map(async filePath => {
      // Skips binary, oversized, symlinked and unreadable files
      const content = await readTrackable(filePath);
      if (content !== undefined) batch.push({ filePath, content });
    }));
    if (batch.length > 0) {
      // Through the queue, like every other write (upstream wrote outside it, racing other ops)
      this.gitQueue = this.gitQueue.then(() => g.snapshotBatch(batch)).catch(err => this.reportGitError('initial snapshot', err));
      await this.gitQueue;
    }
  }

  private currentSettings() {
    return { ignorePatterns: this._ignorePatterns, respectGitignore: this._respectGitignore, clearOnBranchSwitch: this._clearOnBranchSwitch, quoteRotationInterval: this._quoteRotationInterval, useDiffEditor: this._useDiffEditor, showInlineDecorations: this._showInlineDecorations };
  }

  setIgnorePatterns(patterns: string[]): void {
    this._ignorePatterns = patterns;
    if (this._enabled && this._git) {
      this._git.saveSettings({ ...this.currentSettings(), ignorePatterns: patterns });
    }
  }

  setRespectGitignore(value: boolean): void {
    this._respectGitignore = value;
    if (this._enabled && this._git) {
      this._git.saveSettings({ ...this.currentSettings(), respectGitignore: value });
    }
  }

  setClearOnBranchSwitch(value: boolean): void {
    this._clearOnBranchSwitch = value;
    if (this._enabled && this._git) {
      this._git.saveSettings({ ...this.currentSettings(), clearOnBranchSwitch: value });
    }
  }

  setQuoteRotationInterval(value: number): void {
    const normalized = (Number.isFinite(value) && value >= 0) ? Math.floor(value) : 0;
    this._quoteRotationInterval = normalized;
    if (this._enabled && this._git) {
      this._git.saveSettings({ ...this.currentSettings(), quoteRotationInterval: normalized });
    }
  }

  setUseDiffEditor(value: boolean): void {
    log(`settings: useDiffEditor=${value}`);
    this._useDiffEditor = value;
    if (this._enabled && this._git) {
      this._git.saveSettings({ ...this.currentSettings(), useDiffEditor: value });
    }
  }

  setShowInlineDecorations(value: boolean): void {
    log(`settings: showInlineDecorations=${value}`);
    this._showInlineDecorations = value;
    if (this._enabled && this._git) {
      this._git.saveSettings({ ...this.currentSettings(), showInlineDecorations: value });
    }
  }

  /**
   * Reload all settings from settings.json (called when settings.json is modified externally).
   * Returns the new ignorePatterns if enabled, null if not enabled or no git.
   */
  reloadIgnorePatterns(): string[] | null {
    if (!this._enabled || !this._git) return null;
    const settings = this._git.loadSettings();
    this._ignorePatterns = settings.ignorePatterns;
    this._respectGitignore = settings.respectGitignore;
    this._clearOnBranchSwitch = settings.clearOnBranchSwitch;
    this._quoteRotationInterval = settings.quoteRotationInterval;
    this._useDiffEditor = settings.useDiffEditor;
    this._showInlineDecorations = settings.showInlineDecorations;
    return this._ignorePatterns;
  }

  /**
   * Sync tracked files with current ignore rules.
   * - Removes baselines for files that are now ignored.
   * - Snapshots files newly allowed by current rules but not yet tracked.
   * Called after ignorePatterns / respectGitignore / .gitignore changes.
   */
  syncIgnoreState(shouldIgnore: (filePath: string, isDirectory?: boolean) => boolean): Promise<void> {
    return this.whileBusy(() => this.syncIgnoreStateNow(shouldIgnore));
  }

  private async syncIgnoreStateNow(shouldIgnore: (filePath: string, isDirectory?: boolean) => boolean): Promise<void> {
    const g = this._git;
    if (!g || !this.workspaceRoot) return;

    const collect = async (dir: string): Promise<string[]> => {
      let results: string[] = [];
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        return results;
      }
      for (const entry of entries) {
        const full = normalizePath(path.join(dir, entry.name));
        const isDir = entry.isDirectory();
        if (shouldIgnore(full, isDir)) continue;
        if (isDir) {
          results = results.concat(await collect(full));
        } else if (entry.isFile()) {
          results.push(full);
        }
      }
      return results;
    };

    const [allowedFiles, trackedFiles] = await Promise.all([
      collect(this.workspaceRoot),
      g.listTrackedFiles(),
    ]);

    // Remove tracked files that are now ignored (from git and from in-memory state)
    const allowedSet = new Set(allowedFiles);
    const toRemove = trackedFiles.filter(fp => !allowedSet.has(fp));
    // Also remove in-memory state entries that are ignored but have no git baseline (e.g. new files in reviewing)
    for (const fp of this.state.keys()) {
      if (!allowedSet.has(fp) && !toRemove.includes(fp)) {
        this.state.delete(fp);
      }
    }
    if (toRemove.length > 0) {
      log(`syncIgnoreState: removing ${toRemove.length} file(s): ${logFileList(toRemove, this.workspaceRoot)}`);
    }
    for (const fp of toRemove) {
      this.state.delete(fp);
    }
    if (toRemove.length > 0) {
      this.gitQueue = this.gitQueue.then(() => g.removeFileBatch(toRemove)).catch(err => this.reportGitError('removing ignored files', err));
      this.schedulePrune();
    }

    // Add newly allowed files not yet tracked (check both git HEAD and in-memory state
    // to avoid re-adding files that were loaded from index but not yet committed to HEAD).
    //
    // These files are silently snapshotted with their current content as baseline,
    // rather than treated as "new" (baseline='') which would produce hunks. This is
    // intentional to avoid flooding the user with false positives when:
    // - ignore rules changed and previously-ignored files are now un-ignored
    // - a large number of files become visible at once
    // Genuine new files created while hunkwise is running are caught by
    // FileWatcher.onDidCreate, not this path. This is intentionally consistent
    // with the onDiskChange fallback which also silently adopts content.
    const trackedSet = new Set(trackedFiles);
    for (const fp of this.state.keys()) trackedSet.add(fp);
    const toAdd = allowedFiles.filter(fp => !trackedSet.has(fp));
    if (toAdd.length > 0) {
      log(`syncIgnoreState: adding ${toAdd.length} file(s): ${logFileList(toAdd, this.workspaceRoot)}`);
    }
    if (toAdd.length > 0) {
      const batch: { filePath: string; content: string }[] = [];
      await Promise.all(toAdd.map(async fp => {
        const content = await readTrackable(fp);
        if (content !== undefined) batch.push({ filePath: fp, content });
      }));
      if (batch.length > 0) {
        this.gitQueue = this.gitQueue.then(() => g.snapshotBatch(batch)).catch(err => this.reportGitError('adding baselines', err));
      }
    }

    // Wait for all queued git operations to complete
    await this.gitQueue;
  }

  /**
   * Adopt the files on disk as baselines.
   *
   * - keepPending = true (automatic, on branch switch): files already under review keep their
   *   baselines and stay under review, so the checkout itself does not show up as hunks but
   *   unreviewed agent edits are not silently accepted. Upstream always cleared them (audit M-4).
   * - keepPending = false (the explicit hunkwise.clearHunks command): every pending review is
   *   accepted.
   *
   * Must be called while FileWatcher events are suppressed so checkout-induced events don't race.
   */
  async clearHunksOnBranchSwitch(
    shouldIgnore?: (filePath: string, isDirectory?: boolean) => boolean,
    keepPending = false
  ): Promise<void> {
    const g = this._git;
    if (!g || !this.workspaceRoot) return;

    const pending = new Set(keepPending ? this.state.keys() : []);
    log(`clearHunksOnBranchSwitch: re-baselining files; keeping ${pending.size} pending review(s)`);

    const collect = async (dir: string): Promise<string[]> => {
      let results: string[] = [];
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        return results;
      }
      for (const entry of entries) {
        const full = normalizePath(path.join(dir, entry.name));
        const isDir = entry.isDirectory();
        if (shouldIgnore?.(full, isDir)) continue;
        if (isDir) {
          results = results.concat(await collect(full));
        } else if (entry.isFile()) {
          results.push(full);
        }
      }
      return results;
    };

    const [diskFiles, trackedFiles] = await Promise.all([
      collect(this.workspaceRoot),
      g.listTrackedFiles(),
    ]);
    // Clear only once the store has been read, so a read failure leaves state intact
    if (!keepPending) this.state.clear();

    // Re-baseline every file that is not under review
    const diskSet = new Set(diskFiles);
    const batch: { filePath: string; content: string }[] = [];
    await Promise.all(diskFiles.filter(fp => !pending.has(fp)).map(async fp => {
      const content = await readTrackable(fp);
      if (content !== undefined) batch.push({ filePath: fp, content });
    }));

    // Drop baselines for files that no longer exist, unless they are under review
    const toRemove = trackedFiles.filter(fp => !diskSet.has(fp) && !pending.has(fp));

    if (toRemove.length > 0) {
      this.gitQueue = this.gitQueue.then(() => g.removeFileBatch(toRemove)).catch(err => this.reportGitError('branch switch', err));
    }
    if (batch.length > 0) {
      this.gitQueue = this.gitQueue.then(() => g.snapshotBatch(batch)).catch(err => this.reportGitError('branch switch', err));
    }
    this.schedulePrune();

    // Wait for all git ops to complete before returning
    await this.gitQueue;
  }

  /**
   * Reset extension to disabled state (called when hunkwiseDir is deleted externally).
   */
  resetToDisabled(): void {
    if (this.pruneTimer) { clearTimeout(this.pruneTimer); this.pruneTimer = undefined; }
    this._enabled = false;
    this._ignorePatterns = [...DEFAULT_IGNORE_PATTERNS];
    this._useDiffEditor = false;
    this._showInlineDecorations = true;
    this.state.clear();
    this._git = undefined;
    this.gitQueue = Promise.resolve();
  }

  /** Wait for all pending git operations to complete. Call on deactivate. */
  async flush(): Promise<void> {
    await this.gitQueue;
  }

  /** Cancel any pending saves (no-op now, kept for API compatibility). */
  cancelPendingSave(): void {}
}
