import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { StateManager } from './stateManager';
import { FileWatcher } from './fileWatcher';
import { DecorationManager } from './decorationManager';
import { ReviewPanel } from './reviewPanel';
import { registerCommands, acceptHunk, discardHunk } from './commands';
import { DiffCodeLensProvider } from './diffCodeLens';
import { initLog, log } from './log';
import { resolveGitLocation } from './ignoreRules';

const LEGACY_WARNED_KEY = 'hunkwise.legacyStoreWarned';

/**
 * Delete every workspace's stored baselines. Storage dirs are found by scanning VS Code's
 * workspaceStorage for this extension's folder; only paths of exactly that shape are removed.
 */
async function purgeAllStoredBaselines(context: vscode.ExtensionContext, stateManager: StateManager, onStateChanged: () => void): Promise<void> {
  const choice = await vscode.window.showWarningMessage(
    'Delete the hunkwise baselines stored for ALL workspaces? Pending reviews are lost and hunkwise is disabled everywhere. Your project files are not touched.',
    { modal: true },
    'Delete'
  );
  if (choice !== 'Delete') return;
  if (stateManager.enabled) await stateManager.setEnabled(false);
  const extDirName = path.basename(context.globalStorageUri.fsPath);
  // workspaceStorage roots to scan: the one holding this workspace's storage, plus the ones next
  // to globalStorage (default profile) and next to the User dir (non-default profiles).
  const roots = new Set<string>();
  if (context.storageUri) roots.add(path.dirname(path.dirname(context.storageUri.fsPath)));
  roots.add(path.join(path.dirname(path.dirname(context.globalStorageUri.fsPath)), 'workspaceStorage'));
  for (let dir = context.globalStorageUri.fsPath; path.dirname(dir) !== dir; dir = path.dirname(dir)) {
    if (path.basename(dir) === 'User') { roots.add(path.join(dir, 'workspaceStorage')); break; }
  }
  const storageDirs: string[] = [];
  for (const root of roots) {
    let entries: string[] = [];
    try { entries = fs.readdirSync(root); } catch { continue; }
    for (const entry of entries) storageDirs.push(path.join(root, entry, extDirName));
  }
  let removed = 0;
  for (const dir of new Set(storageDirs)) {
    for (const sub of ['git', 'worktree', 'settings.json']) {
      const target = path.join(dir, sub);
      if (!fs.existsSync(target)) continue;
      try {
        fs.rmSync(target, { recursive: true, force: true });
        removed++;
      } catch (err) {
        log(`purge: failed to remove ${target}: ${err}`);
      }
    }
  }
  onStateChanged();
  void vscode.window.showInformationMessage(`hunkwise: removed ${removed} stored item(s).`);
}

export async function activate(context: vscode.ExtensionContext): Promise<{ getReviewPanel: () => ReviewPanel | undefined; getStateManager: () => StateManager | undefined; getFileWatcher: () => FileWatcher | undefined } | undefined> {
  initLog();
  const ext = vscode.extensions.getExtension('molon.hunkwise');
  log(`activate v${ext?.packageJSON?.version ?? '?'}`);
  // Baselines live in VS Code's per-workspace extension storage, outside the workspace, so a
  // repository (or an agent with workspace write access) cannot plant or read them (audit H-1).
  const stateManager = new StateManager(context.storageUri?.fsPath);
  stateManager.onRollback = () => onStateChanged();

  const legacyDir = stateManager.legacyWorkspaceDir;
  if (legacyDir && fs.existsSync(legacyDir) && !context.workspaceState.get<boolean>(LEGACY_WARNED_KEY)) {
    void context.workspaceState.update(LEGACY_WARNED_KEY, true);
    void vscode.window.showWarningMessage(
      `This workspace contains ${path.join('.vscode', 'hunkwise')} (the baseline store used by upstream hunkwise ≤ 0.0.29, or a copy committed to the repository). ` +
      'This build never reads or runs anything from it. It may still hold copies of old file contents: inspect it and delete it yourself.'
    );
  }

  // Content provider for showing baselines in diff view
  const baselineChangeEmitter = new vscode.EventEmitter<vscode.Uri>();
  context.subscriptions.push(
    baselineChangeEmitter,
    vscode.workspace.registerTextDocumentContentProvider('hunkwise-baseline', {
      onDidChange: baselineChangeEmitter.event,
      provideTextDocumentContent(uri: vscode.Uri): string {
        const filePath = uri.fsPath;
        const fileState = stateManager.getFile(filePath);
        return fileState?.baseline ?? '';  // null baseline → '' for diff display
      },
    })
  );

  let decorationManager: DecorationManager | undefined;
  let reviewPanel: ReviewPanel | undefined;
  let diffCodeLensProvider: DiffCodeLensProvider | undefined;

  // Original state-changed callback — no diff-editor side effects
  function onStateChanged(): void {
    decorationManager?.refresh();
    reviewPanel?.refresh();
    diffCodeLensProvider?.fire();
  }

  /** Notify the diff editor that a specific file's baseline changed (only after accept). */
  function fireBaselineChange(filePath: string): void {
    baselineChangeEmitter.fire(vscode.Uri.file(filePath).with({ scheme: 'hunkwise-baseline' }));
  }

  /**
   * Close tabs for files that are no longer in reviewing state.
   * - Hunkwise diff tabs: always close; reopen normal editor if file still exists on disk
   * - Normal tabs for deleted files: close (new file was discarded)
   */
  async function closeStaleTabs(): Promise<void> {
    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        // Hunkwise diff tab (normal file or deleted file)
        if (tab.input instanceof vscode.TabInputTextDiff
          && tab.input.original.scheme === 'hunkwise-baseline') {
          // For deleted files, modified is untitled:path.deleted; extract real path from original
          const filePath = tab.input.modified.scheme === 'file'
            ? tab.input.modified.fsPath
            : tab.input.original.fsPath;
          const fileState = stateManager.getFile(filePath);
          if (!fileState || fileState.status !== 'reviewing') {
            await vscode.window.tabGroups.close(tab);
            if (fs.existsSync(filePath)) {
              await vscode.window.showTextDocument(vscode.Uri.file(filePath));
            }
          }
          continue;
        }
        // Normal text tab for a deleted file that exited reviewing
        if (tab.input instanceof vscode.TabInputText) {
          const filePath = tab.input.uri.fsPath;
          if (tab.input.uri.scheme === 'file' && !fs.existsSync(filePath)) {
            const fileState = stateManager.getFile(filePath);
            if (!fileState || fileState.status !== 'reviewing') {
              await vscode.window.tabGroups.close(tab);
            }
          }
        }
      }
    }
  }

  let syncIgnore: () => void;
  const fileWatcher = new FileWatcher(stateManager, onStateChanged, () => syncIgnore());
  syncIgnore = () => stateManager.syncIgnoreState((fp, isDir) => fileWatcher.shouldIgnore(fp, isDir)).then(onStateChanged);
  // Register watcher early so gitignoreMatcher is initialized before load().
  // Suppress events during load to avoid race conditions where file changes
  // fire before state is fully restored from git.
  fileWatcher.register(context);
  fileWatcher.suppressAll();

  try {
    await stateManager.load((fp, isDir) => fileWatcher.shouldIgnore(fp, isDir));
    log(`loaded state: enabled=${stateManager.enabled}, files=${stateManager.getAllFiles().size}`);
  } finally {
    fileWatcher.resumeAll();
  }

  decorationManager = new DecorationManager(stateManager, (command, filePath, hId) => {
    if (command === 'accept') {
      acceptHunk(stateManager, filePath, hId, () => { onStateChanged(); fireBaselineChange(filePath); void closeStaleTabs().catch(err => log(`closeStaleTabs: ${err}`)); }, 'inset');
    } else {
      discardHunk(stateManager, fileWatcher, filePath, hId, () => { onStateChanged(); void closeStaleTabs().catch(err => log(`closeStaleTabs: ${err}`)); }, 'inset');
    }
  });

  context.subscriptions.push(
    vscode.window.onDidChangeVisibleTextEditors(editors => {
      decorationManager?.refresh(editors);
      diffCodeLensProvider?.fire();
    }),
    vscode.window.onDidChangeActiveTextEditor(editor => {
      if (editor) decorationManager?.refresh([editor]);
      diffCodeLensProvider?.fire();
    }),
    vscode.workspace.onDidChangeTextDocument(e => {
      if (e.document.uri.scheme !== 'file') return;
      const editor = vscode.window.visibleTextEditors.find(
        ed => ed.document.uri.fsPath === e.document.uri.fsPath
      );
      if (editor) decorationManager?.refresh([editor]);
      reviewPanel?.refresh();
    }),
  );

  reviewPanel = new ReviewPanel(context, stateManager, fileWatcher, onStateChanged, fireBaselineChange, closeStaleTabs);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('hunkwiseToolbar', reviewPanel)
  );

  registerCommands(context, stateManager, fileWatcher, reviewPanel, onStateChanged);

  // ── Diff CodeLens ─────────────────────────────────────────────────────────
  diffCodeLensProvider = new DiffCodeLensProvider(stateManager);
  context.subscriptions.push(
    diffCodeLensProvider,
    vscode.languages.registerCodeLensProvider({ scheme: 'file' }, diffCodeLensProvider),
    vscode.commands.registerCommand('hunkwise.codeLensAcceptHunk', (filePath: unknown, hId: unknown) => {
      if (typeof filePath !== 'string' || typeof hId !== 'string') return;
      acceptHunk(stateManager, filePath, hId, () => { onStateChanged(); fireBaselineChange(filePath); void closeStaleTabs().catch(err => log(`closeStaleTabs: ${err}`)); }, 'codeLens');
    }),
    vscode.commands.registerCommand('hunkwise.codeLensDiscardHunk', (filePath: unknown, hId: unknown) => {
      if (typeof filePath !== 'string' || typeof hId !== 'string') return;
      discardHunk(stateManager, fileWatcher, filePath, hId, () => { onStateChanged(); void closeStaleTabs().catch(err => log(`closeStaleTabs: ${err}`)); }, 'codeLens');
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('hunkwise.openSettings', () => {
      reviewPanel?.openSettings();
    }),
    vscode.commands.registerCommand('hunkwise.purgeStoredBaselines', () =>
      purgeAllStoredBaselines(context, stateManager, onStateChanged)
    ),
    vscode.commands.registerCommand('hunkwise.refresh', async () => {
      if (!stateManager.enabled) return;
      reviewPanel?.setLoading(true);
      try {
        await stateManager.rebuildState((fp, isDir) => fileWatcher.shouldIgnore(fp, isDir));
        onStateChanged();
      } catch (err) {
        log(`refresh: error — ${err}`);
      } finally {
        reviewPanel?.setLoading(false);
      }
    })
  );

  // Sync ignore state on startup in case .gitignore or ignorePatterns
  // changed while VSCode was closed. Show loading state during sync so
  // the panel doesn't flash stale data before the sync completes.
  if (stateManager.enabled) {
    reviewPanel.setLoading(true);
    log('startup sync: begin');
    Promise.all([
      new Promise(resolve => setTimeout(resolve, 750)),
      stateManager.syncIgnoreState((fp, isDir) => fileWatcher.shouldIgnore(fp, isDir)),
    ]).then(() => {
      log('startup sync: complete');
      reviewPanel?.setLoading(false);
      onStateChanged();
    }).catch((err) => {
      log(`startup sync: error — ${err}`);
      reviewPanel?.setLoading(false);
      onStateChanged();
    });
  } else {
    onStateChanged();
  }

  // ── Watch the storage dir's git/ for deletion ──────────────────────────────
  // Detects: git dir deleted → reset to disabled (with a warning); settings.json changed → reload patterns.
  const hunkwiseDir = stateManager.dir;
  if (hunkwiseDir) {
    const gitDir = path.join(hunkwiseDir, 'git');
    let settingsWatcher: fs.FSWatcher | undefined;

    const startSettingsWatch = () => {
      if (!fs.existsSync(hunkwiseDir)) return;
      try {
        settingsWatcher = fs.watch(hunkwiseDir, { persistent: false }, (_eventType, filename) => {
          if (filename === 'settings.json') {
            stateManager.reloadIgnorePatterns();
            syncIgnore();
          }
        });
      } catch (err) { log(`settings watch failed: ${err}`); }
    };

    // Poll for git dir existence — detect external deletion
    const pollInterval = setInterval(() => {
      const gitExists = fs.existsSync(gitDir);
      if (!gitExists && stateManager.enabled) {
        log('git dir deleted externally — resetting to disabled');
        settingsWatcher?.close();
        settingsWatcher = undefined;
        const pending = stateManager.getAllFiles().size;
        stateManager.resetToDisabled();
        onStateChanged();
        // Upstream reset silently, so deleting the store made pending changes vanish (audit M-4).
        void vscode.window.showWarningMessage(
          `hunkwise: the baseline store was deleted outside hunkwise, so hunkwise has been disabled.` +
          (pending > 0 ? ` ${pending} file(s) were awaiting review; inspect them with your own version control.` : '')
        );
      } else if (gitExists && stateManager.enabled && !settingsWatcher) {
        startSettingsWatch();
      }
    }, 1000);

    startSettingsWatch();

    context.subscriptions.push({
      dispose: () => {
        clearInterval(pollInterval);
        settingsWatcher?.close();
      },
    });
  }

  // ── Watch .git/HEAD for branch switches ─────────────────────────────────────
  // When clearOnBranchSwitch is enabled, suppress FileWatcher during the switch
  // so that file create/delete/change events caused by git checkout don't produce
  // false reviewing entries, then re-sync all baselines to the new branch content.
  //
  // On macOS, git checkout replaces .git/HEAD via atomic rename, which can
  // invalidate fs.watch. We recreate the watcher after every event.
  //
  // No extra delay is needed after clearHunksOnBranchSwitch completes: the
  // re-sync updates all baselines to match current disk content, so any late
  // FSEvents that arrive after resumeAll() will compare disk vs baseline,
  // find 0 hunks, and be harmless no-ops.
  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (workspaceRoot) {
    // Resolve the per-worktree git dir so linked worktrees and submodules (where .git is a file) work
    const gitLocation = resolveGitLocation(workspaceRoot);
    const gitHeadPath = gitLocation ? path.join(gitLocation.gitDir, 'HEAD') : path.join(workspaceRoot, '.git', 'HEAD');
    let lastHead: string | undefined;
    try { lastHead = fs.readFileSync(gitHeadPath, 'utf-8').trim(); } catch { /* no .git */ }

    if (lastHead !== undefined) {
      let headWatcher: fs.FSWatcher | undefined;
      const startHeadWatch = () => {
        headWatcher?.close();
        headWatcher = undefined;
        try {
          headWatcher = fs.watch(gitHeadPath, { persistent: false }, () => {
            // Recreate watcher immediately — on macOS, git checkout replaces
            // .git/HEAD via atomic rename, which can invalidate fs.watch.
            startHeadWatch();

            if (!stateManager.enabled || !stateManager.clearOnBranchSwitch) return;
            let currentHead: string | undefined;
            try { currentHead = fs.readFileSync(gitHeadPath, 'utf-8').trim(); } catch { return; }
            if (currentHead !== lastHead) {
              lastHead = currentHead;
              log(`branch switched → suppressing file watcher and clearing hunks`);
              fileWatcher.suppressAll();
              stateManager.clearHunksOnBranchSwitch(
                (fp, isDir) => fileWatcher.shouldIgnore(fp, isDir),
                /* keepPending */ true
              ).then(() => {
                fileWatcher.resumeAll();
                onStateChanged();
              }).catch((err) => {
                log(`clearHunksOnBranchSwitch error: ${err}`);
                fileWatcher.resumeAll();
                onStateChanged();
              });
            }
          });
        } catch (err) { log(`HEAD watch failed: ${err}`); }
      };
      startHeadWatch();
      context.subscriptions.push({ dispose: () => headWatcher?.close() });
    }
  }

  context.subscriptions.push({
    dispose: () => { decorationManager?.dispose(); },
  });

  activeStateManager = stateManager;
  activeReviewPanel = reviewPanel;
  activeFileWatcher = fileWatcher;

  // The state manager holds every baseline; expose it only to the integration tests, not to
  // every other installed extension (audit I-4).
  if (context.extensionMode !== vscode.ExtensionMode.Test) return undefined;
  return { getReviewPanel, getStateManager, getFileWatcher };
}

let activeStateManager: StateManager | undefined;
let activeReviewPanel: ReviewPanel | undefined;
let activeFileWatcher: FileWatcher | undefined;

/** Exposed for integration tests */
export function getReviewPanel(): ReviewPanel | undefined {
  return activeReviewPanel;
}

/** Exposed for integration tests */
export function getStateManager(): StateManager | undefined {
  return activeStateManager;
}

/** Exposed for integration tests */
export function getFileWatcher(): FileWatcher | undefined {
  return activeFileWatcher;
}

export async function deactivate(): Promise<void> {
  log('deactivate');
  await activeStateManager?.flush();
}
