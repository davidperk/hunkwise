import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { normalizePath } from './pathNormalize';
import { isTrackableText } from './trackable';

const execFileAsync = promisify(execFile);

interface Settings {
  ignorePatterns: string[];
  respectGitignore: boolean;
  clearOnBranchSwitch: boolean;
  quoteRotationInterval: number;
  useDiffEditor: boolean;
  showInlineDecorations: boolean;
}

const DEFAULT_SETTINGS: Settings = {
  ignorePatterns: process.platform === 'darwin' ? ['.git', '.DS_Store'] : ['.git'],
  respectGitignore: true,
  clearOnBranchSwitch: false,
  quoteRotationInterval: 30,
  useDiffEditor: false,
  showInlineDecorations: true,
};

/** Upper bound for reading a baseline back from git. Capture is capped lower (see trackable.ts). */
const MAX_BUFFER = 64 * 1024 * 1024;

/**
 * Upper bound for one git call. A git process that hangs (e.g. on a stuck filesystem) would
 * otherwise stall the serialized write queue without any error; now it is killed and reported.
 */
const GIT_TIMEOUT_MS = 120_000;

/**
 * Config overrides passed with `-c` on every git invocation. Command-line config beats every
 * config file, so neither the user's global/system config nor a tampered repo-local config can
 * enable hooks, fsmonitor, filters, signing, auto-gc or network transports.
 */
const HARDENING_ARGS: readonly string[] = [
  '-c', `core.hooksPath=${os.devNull}`,
  '-c', 'core.fsmonitor=false',
  '-c', 'core.untrackedCache=false',
  '-c', `core.attributesFile=${os.devNull}`,
  '-c', `core.excludesFile=${os.devNull}`,
  '-c', 'core.quotepath=false',
  '-c', 'core.logAllRefUpdates=false',
  '-c', 'commit.gpgSign=false',
  '-c', 'gc.auto=0',
  '-c', 'maintenance.auto=false',
  '-c', 'protocol.allow=never',
  '-c', 'credential.helper=',
];

/** Environment variables copied from the extension host; everything else is dropped. */
const PASSTHROUGH_ENV = ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP', 'TMPDIR', 'LANG'];

/**
 * Stores per-file baselines in a private git object store.
 *
 * Hardened layout (differs from upstream hunkwise <= 0.0.29):
 *   <storageDir>/settings.json  — user preferences
 *   <storageDir>/git/           — GIT_DIR: object store + index (the index is the source of truth)
 *   <storageDir>/worktree/      — GIT_WORK_TREE: always empty
 *
 * <storageDir> is the extension's per-workspace storage (context.storageUri), which lives outside
 * the workspace. Nothing is ever read from or written to the workspace's .vscode directory, so a
 * repository or an agent with workspace write access cannot plant git config or hooks here.
 *
 * Baselines are kept only in the index: no commits (so no hooks, no signing), no refs and no
 * reflog. prune() deletes blobs that are no longer referenced, so superseded baselines are not
 * recoverable from the store.
 */
export class HunkwiseGit {
  private storageDir: string;
  private gitDir: string;
  private emptyWorkTree: string;
  private workspaceRoot: string;
  private gitInitialized = false;
  private destroyed = false;
  private initPromise: Promise<void> | undefined;
  private log: (message: string) => void;

  constructor(storageDir: string, workspaceRoot: string, logger?: (message: string) => void) {
    this.storageDir = storageDir;
    this.gitDir = path.join(storageDir, 'git');
    this.emptyWorkTree = path.join(storageDir, 'worktree');
    this.workspaceRoot = workspaceRoot;
    this.log = logger ?? ((msg: string) => console.warn(`[hunkwise] ${msg}`));
  }

  // ── env / low-level git ───────────────────────────────────────────────────

  private get env(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const key of PASSTHROUGH_ENV) {
      const value = process.env[key];
      if (value !== undefined) env[key] = value;
    }
    return {
      ...env,
      HOME: this.storageDir,
      GIT_DIR: this.gitDir,
      GIT_WORK_TREE: this.emptyWorkTree,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: os.devNull,
      GIT_ATTR_NOSYSTEM: '1',
      GIT_LITERAL_PATHSPECS: '1',
      GIT_TERMINAL_PROMPT: '0',
    };
  }

  private async git(args: string[]): Promise<string> {
    const run = async () => {
      const { stdout } = await execFileAsync('git', [...HARDENING_ARGS, ...args], {
        cwd: this.emptyWorkTree,
        env: this.env,
        maxBuffer: MAX_BUFFER,
        timeout: GIT_TIMEOUT_MS,
      });
      return stdout;
    };
    try {
      return await run();
    } catch (err) {
      // A git process killed mid-write (crash, forced quit) leaves index.lock behind and every
      // later write fails. Remove a lock that is clearly stale and retry once.
      if (this.removeStaleIndexLock(err)) return run();
      throw err;
    }
  }

  private removeStaleIndexLock(err: unknown): boolean {
    if (!/index\.lock/.test(String((err as { stderr?: string })?.stderr ?? err))) return false;
    const lock = path.join(this.gitDir, 'index.lock');
    try {
      const age = Date.now() - fs.statSync(lock).mtimeMs;
      if (age < 30_000) return false;
      fs.unlinkSync(lock);
      this.log(`removed stale index.lock (${Math.round(age / 1000)}s old)`);
      return true;
    } catch {
      return false;
    }
  }

  private hashObject(content: string): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const child = execFile(
        'git',
        [...HARDENING_ARGS, 'hash-object', '-w', '--no-filters', '--stdin'],
        { cwd: this.emptyWorkTree, env: this.env, timeout: GIT_TIMEOUT_MS },
        (err, stdout) => (err ? reject(err) : resolve(stdout.trim()))
      );
      child.stdin!.end(content, 'utf-8');
    });
  }

  /**
   * Workspace-relative, '/'-separated path for the index. Refuses paths outside the workspace so
   * nothing outside it can ever be recorded.
   */
  private toRel(filePath: string): string {
    const rel = normalizePath(path.relative(this.workspaceRoot, filePath)).split(path.sep).join('/');
    if (!rel || rel === '.' || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) {
      throw new Error(`path is outside the workspace: ${filePath}`);
    }
    return rel;
  }

  /**
   * Refuse to store content for a path that is a symlink, or whose real location is outside the
   * workspace (e.g. under a symlinked directory). Content read through such a path may be a file
   * the user never meant hunkwise to copy, such as a key (audit L-6). Paths that do not exist
   * (deleted files, tests) are allowed: there is nothing to follow.
   */
  private assertStorable(filePath: string): void {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(filePath);
    } catch {
      return;
    }
    if (st.isSymbolicLink()) throw new Error(`refusing to store a symbolic link: ${filePath}`);
    const real = fs.realpathSync(filePath);
    const root = fs.realpathSync(this.workspaceRoot);
    const rel = path.relative(root, real);
    if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
      throw new Error(`refusing to store a file that resolves outside the workspace: ${filePath}`);
    }
  }

  // ── settings.json ─────────────────────────────────────────────────────────

  private get settingsPath(): string {
    return path.join(this.storageDir, 'settings.json');
  }

  loadSettings(): Settings {
    try {
      const raw = fs.readFileSync(this.settingsPath, 'utf-8');
      const parsed = JSON.parse(raw) as Partial<Settings>;
      return {
        ignorePatterns: Array.isArray(parsed.ignorePatterns)
          ? parsed.ignorePatterns.filter((p): p is string => typeof p === 'string')
          : [...DEFAULT_SETTINGS.ignorePatterns],
        respectGitignore: typeof parsed.respectGitignore === 'boolean' ? parsed.respectGitignore : DEFAULT_SETTINGS.respectGitignore,
        clearOnBranchSwitch: typeof parsed.clearOnBranchSwitch === 'boolean' ? parsed.clearOnBranchSwitch : DEFAULT_SETTINGS.clearOnBranchSwitch,
        quoteRotationInterval: (typeof parsed.quoteRotationInterval === 'number' && Number.isFinite(parsed.quoteRotationInterval) && parsed.quoteRotationInterval >= 0)
          ? parsed.quoteRotationInterval
          : DEFAULT_SETTINGS.quoteRotationInterval,
        useDiffEditor: typeof parsed.useDiffEditor === 'boolean'
          ? parsed.useDiffEditor
          : DEFAULT_SETTINGS.useDiffEditor,
        showInlineDecorations: typeof parsed.showInlineDecorations === 'boolean'
          ? parsed.showInlineDecorations
          : DEFAULT_SETTINGS.showInlineDecorations,
      };
    } catch {
      return { ...DEFAULT_SETTINGS, ignorePatterns: [...DEFAULT_SETTINGS.ignorePatterns] };
    }
  }

  saveSettings(settings: Settings): void {
    try {
      fs.mkdirSync(this.storageDir, { recursive: true });
      fs.writeFileSync(this.settingsPath, JSON.stringify(settings, null, 2), 'utf-8');
    } catch (err) {
      this.log(`saveSettings failed: ${err}`);
    }
  }

  /**
   * Merge defaults into existing settings.json.
   * Fields already present are kept; missing fields are added.
   * Returns the resulting settings.
   */
  mergeDefaultSettings(defaults: Settings): Settings {
    const existing = fs.existsSync(this.settingsPath) ? this.loadSettings() : ({} as Partial<Settings>);
    const merged: Settings = { ...defaults, ...existing };
    this.saveSettings(merged);
    return merged;
  }

  // ── git init ──────────────────────────────────────────────────────────────

  async initGit(): Promise<void> {
    if (this.destroyed || this.gitInitialized) return;
    // Serialize concurrent calls — only one init runs at a time
    if (this.initPromise) return this.initPromise;
    this.initPromise = this.doInitGit();
    try {
      await this.initPromise;
    } finally {
      this.initPromise = undefined;
    }
  }

  private async doInitGit(): Promise<void> {
    fs.mkdirSync(this.emptyWorkTree, { recursive: true });
    // HEAD must exist for a valid repo. If the directory exists without it the repo is corrupted
    // (e.g. interrupted init): re-initialize from scratch.
    const headPath = path.join(this.gitDir, 'HEAD');
    if (!fs.existsSync(this.gitDir) || !fs.existsSync(headPath)) {
      if (fs.existsSync(this.gitDir)) {
        this.log('initGit: corrupted git dir detected (HEAD missing), re-initializing');
        fs.rmSync(this.gitDir, { recursive: true, force: true });
      }
      if (this.destroyed) return;
      fs.mkdirSync(this.gitDir, { recursive: true });
      // --template= : no sample hooks or other template files are copied in.
      await this.git(['init', '-q', '--template=']);
      if (this.destroyed) return;
      // Belt and braces: the same settings HARDENING_ARGS enforces, persisted locally.
      for (const [key, value] of [
        ['core.logAllRefUpdates', 'false'],
        ['core.fsmonitor', 'false'],
        ['core.hooksPath', os.devNull],
        ['gc.auto', '0'],
      ]) {
        await this.git(['config', key, value]);
      }
    }
    if (this.destroyed) return;
    this.gitInitialized = true;
  }

  // ── snapshot / remove ─────────────────────────────────────────────────────

  /** Store content as the baseline for filePath (written to the index; no commit). */
  async snapshot(filePath: string, content: string): Promise<void> {
    await this.initGit();
    const rel = this.toRel(filePath);
    this.assertStorable(filePath);
    // Backstop for every caller: binary or oversized content is never stored (audit L-3)
    if (!isTrackableText(content)) throw new Error(`refusing to store binary or oversized content: ${rel}`);
    try {
      const hash = await this.hashObject(content);
      await this.git(['update-index', '--add', '--cacheinfo', `100644,${hash},${rel}`]);
    } catch (err) {
      this.log(`snapshot failed for ${rel}: ${err}`);
      throw err;
    }
  }

  /**
   * Rename a file (or all files under a directory) in the index.
   * Reuses existing blob hashes — no content re-hashing needed.
   */
  async renameFile(oldFilePath: string, newFilePath: string): Promise<void> {
    await this.initGit();
    const oldRel = this.toRel(oldFilePath);
    const newRel = this.toRel(newFilePath);
    try {
      // With GIT_LITERAL_PATHSPECS a path matches itself or, for a directory, everything under it.
      const lsOut = await this.git(['ls-files', '-z', '--stage', '--', oldRel]);
      const entries: { mode: string; hash: string; entryRel: string }[] = [];
      for (const record of lsOut.split('\0')) {
        const m = record.match(/^(\d+) ([0-9a-f]+) \d+\t([\s\S]+)$/);
        if (!m) continue;
        entries.push({ mode: m[1], hash: m[2], entryRel: normalizePath(m[3]) });
      }
      if (entries.length === 0) return; // not tracked — nothing to rename

      const CHUNK = 200;
      const oldPaths = entries.map(e => e.entryRel);
      for (let i = 0; i < oldPaths.length; i += CHUNK) {
        await this.git(['update-index', '--force-remove', '--', ...oldPaths.slice(i, i + CHUNK)]);
      }
      for (let i = 0; i < entries.length; i += CHUNK) {
        const cacheArgs = entries.slice(i, i + CHUNK).flatMap(({ mode, hash, entryRel }) => {
          const suffix = entryRel === oldRel ? '' : entryRel.slice(oldRel.length);
          return ['--add', '--cacheinfo', `${mode},${hash},${newRel + suffix}`];
        });
        await this.git(['update-index', ...cacheArgs]);
      }
    } catch (err) {
      this.log(`renameFile failed (${oldRel} → ${newRel}): ${err}`);
      throw err;
    }
  }

  /** Remove a file's baseline from the index. */
  async removeFile(filePath: string): Promise<void> {
    await this.initGit();
    const rel = this.toRel(filePath);
    try {
      await this.git(['update-index', '--force-remove', '--', rel]);
    } catch (err) {
      this.log(`removeFile failed for ${rel}: ${err}`);
      throw err;
    }
  }

  /**
   * Snapshot multiple files at once: hash all blobs, then stage them in chunks.
   * Errors are rethrown so callers can surface them (they were silently swallowed upstream).
   */
  async snapshotBatch(files: { filePath: string; content: string }[]): Promise<void> {
    if (files.length === 0) return;
    await this.initGit();
    try {
      // Symlinks and paths resolving outside the workspace are skipped, not stored
      const storable = files.filter(({ filePath, content }) => {
        try { this.assertStorable(filePath); } catch (err) { this.log(String(err)); return false; }
        if (!isTrackableText(content)) { this.log(`skipping binary or oversized content: ${filePath}`); return false; }
        return true;
      });
      const entries: { rel: string; hash: string }[] = [];
      const PARALLEL = 16;
      for (let i = 0; i < storable.length; i += PARALLEL) {
        entries.push(...await Promise.all(storable.slice(i, i + PARALLEL).map(async ({ filePath, content }) => ({
          rel: this.toRel(filePath),
          hash: await this.hashObject(content),
        }))));
      }
      const CHUNK = 100;
      for (let i = 0; i < entries.length; i += CHUNK) {
        const cacheArgs = entries.slice(i, i + CHUNK).flatMap(({ rel, hash }) => ['--add', '--cacheinfo', `100644,${hash},${rel}`]);
        await this.git(['update-index', ...cacheArgs]);
      }
    } catch (err) {
      this.log(`snapshotBatch failed (${files.length} files): ${err}`);
      throw err;
    }
  }

  /** Remove multiple files from the index in one pass. Errors are rethrown. */
  async removeFileBatch(filePaths: string[]): Promise<void> {
    if (filePaths.length === 0) return;
    await this.initGit();
    try {
      const rels = filePaths.map(fp => this.toRel(fp));
      const CHUNK = 200;
      for (let i = 0; i < rels.length; i += CHUNK) {
        await this.git(['update-index', '--force-remove', '--', ...rels.slice(i, i + CHUNK)]);
      }
    } catch (err) {
      this.log(`removeFileBatch failed (${filePaths.length} files): ${err}`);
      throw err;
    }
  }

  /**
   * Delete every object the index no longer references (superseded or removed baselines).
   * Must run inside the same serialized queue as writes: a blob that has been hashed but not yet
   * staged is unreferenced and would be deleted.
   */
  async prune(): Promise<void> {
    await this.initGit();
    await this.git(['prune', '--expire=now']);
  }

  /** Baseline content for a file, or undefined if it has none. */
  async getBaseline(filePath: string): Promise<string | undefined> {
    await this.initGit();
    let rel: string;
    try { rel = this.toRel(filePath); } catch { return undefined; }
    try {
      // Explicit stage ":0:" so a file literally named "0:foo" is not parsed as stage 0 of "foo".
      return await this.git(['cat-file', 'blob', `:0:${rel}`]);
    } catch {
      return undefined;
    }
  }

  /**
   * Absolute paths of all files that have a baseline. Throws if the index cannot be read, so a
   * damaged store is never mistaken for "nothing tracked" (which would mark every file as new).
   */
  async listTrackedFiles(): Promise<string[]> {
    await this.initGit();
    const out = await this.git(['ls-files', '-z']);
    return out
      .split('\0')
      .filter(Boolean)
      .map(rel => normalizePath(path.join(this.workspaceRoot, rel)));
  }

  // ── destroy ───────────────────────────────────────────────────────────────

  /** Remove the store (called on disable). settings.json is preserved. */
  destroyGit(): void {
    this.gitInitialized = false;
    this.destroyed = true;
    for (const dir of [this.gitDir, this.emptyWorkTree]) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (err) {
        this.log(`destroyGit failed for ${dir}: ${err}`);
      }
    }
  }
}
