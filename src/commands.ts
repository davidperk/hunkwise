import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { StateManager } from './stateManager';
import { FileWatcher } from './fileWatcher';
import { ReviewPanel } from './reviewPanel';
import { computeHunks, hunkId } from './diffEngine';
import { normalizePath } from './pathNormalize';
import { log } from './log';
import { MAX_TRACKED_BYTES, isTrackableText } from './trackable';

export function registerCommands(
  context: vscode.ExtensionContext,
  stateManager: StateManager,
  fileWatcher: FileWatcher,
  reviewPanel: ReviewPanel,
  onStateChanged: () => void
): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('hunkwise.enable', () =>
      enableHunkwise(stateManager, fileWatcher, reviewPanel, onStateChanged)
    ),
    vscode.commands.registerCommand('hunkwise.disable', () =>
      disableHunkwise(stateManager, onStateChanged)
    ),
    vscode.commands.registerCommand('hunkwise.setIgnorePatterns', async (patterns: string[]) => {
      stateManager.setIgnorePatterns(patterns);
      onStateChanged();
      await stateManager.syncIgnoreState((fp, isDir) => fileWatcher.shouldIgnore(fp, isDir));
      onStateChanged();
    }),
    vscode.commands.registerCommand('hunkwise.setRespectGitignore', async (value: boolean) => {
      stateManager.setRespectGitignore(value);
      onStateChanged();
      await stateManager.syncIgnoreState((fp, isDir) => fileWatcher.shouldIgnore(fp, isDir));
      onStateChanged();
    }),
    vscode.commands.registerCommand('hunkwise.setClearOnBranchSwitch', (value: boolean) => {
      stateManager.setClearOnBranchSwitch(value);
    }),
    vscode.commands.registerCommand('hunkwise.clearHunks', async () => {
      await stateManager.clearHunksOnBranchSwitch(
        (fp, isDir) => fileWatcher.shouldIgnore(fp, isDir)
      );
      onStateChanged();
    }),
  );
}

async function enableHunkwise(
  stateManager: StateManager,
  fileWatcher: FileWatcher,
  reviewPanel: ReviewPanel,
  onStateChanged: () => void
): Promise<void> {
  log('enable');
  if (!stateManager.dir) {
    void vscode.window.showErrorMessage('hunkwise needs a folder to be open.');
    return;
  }
  reviewPanel.setLoading(true);
  try {
    await Promise.all([
      new Promise(resolve => setTimeout(resolve, 750)),
      // File events that arrive before the initial snapshot finishes wait for it (whenSettled)
      stateManager.whileBusy(async () => {
        await stateManager.setEnabled(true);
        // Upstream appended ".vscode/hunkwise/" to the project's .gitignore here. The store now
        // lives outside the workspace, so the project is no longer modified.
        await stateManager.snapshotWorkspace((fp, isDir) => fileWatcher.shouldIgnore(fp, isDir));
      }),
    ]);
  } finally {
    reviewPanel.setLoading(false);
  }
  onStateChanged();
}

async function disableHunkwise(
  stateManager: StateManager,
  onStateChanged: () => void
): Promise<void> {
  log('disable');
  await stateManager.setEnabled(false);
  onStateChanged();
}

// ── helpers ─────────────────────────────────────────────────────────────────

function findDoc(filePath: string): vscode.TextDocument | undefined {
  const target = normalizePath(filePath);
  return vscode.workspace.textDocuments.find(d => d.uri.scheme === 'file' && normalizePath(d.uri.fsPath) === target);
}

/**
 * Discard and accept act on the editor buffer and save it. With unsaved edits in the buffer that
 * would persist or swallow them (audit L-2), so refuse instead.
 */
function refuseIfDirty(filePath: string, action: string): boolean {
  const doc = findDoc(filePath);
  if (doc?.isDirty) {
    void vscode.window.showWarningMessage(
      `hunkwise: ${path.basename(filePath)} has unsaved changes. Save or revert them before you ${action}.`
    );
    return true;
  }
  return false;
}

/**
 * Remove a file hunkwise considers new. Moved to the Trash instead of unlinked: hunkwise keeps no
 * copy of new files, so a misclassified file would otherwise be lost for good (audit M-3).
 */
async function moveToTrash(filePath: string): Promise<void> {
  await vscode.workspace.fs.delete(vscode.Uri.file(filePath), { useTrash: true, recursive: false });
}

/**
 * True if writing filePath would land inside the workspace: the nearest existing ancestor must
 * resolve (through symlinks) under the workspace root, and nothing (e.g. a dangling symlink) may
 * already exist at the path (audit L-6).
 */
function isSafeRestoreTarget(filePath: string): boolean {
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!root) return false;
  try {
    fs.lstatSync(filePath);
    return false; // something already exists there (writeFileSync would follow a symlink)
  } catch (err: any) {
    if (err?.code !== 'ENOENT') return false;
  }
  let dir = path.dirname(filePath);
  while (!fs.existsSync(dir)) {
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
  try {
    const rel = path.relative(fs.realpathSync(root), fs.realpathSync(dir));
    return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
  } catch {
    return false;
  }
}

/** True if `p` resolves (through symlinks) to `root` itself or somewhere under it. */
function resolvesUnder(root: string, p: string): boolean {
  const rel = path.relative(fs.realpathSync(root), fs.realpathSync(p));
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

/**
 * Why hunkwise must not write to (or trash) filePath, or undefined if it may. Saving a document
 * opened through a symlink writes to the link's target, so a pending file that was swapped for a
 * symlink to e.g. ~/.zshrc would otherwise receive the baseline on Discard.
 * `allowSymlink`: the path may itself be a link (moving a link to the Trash leaves its target).
 */
function unsafeWriteReason(filePath: string, allowSymlink = false): string | undefined {
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!root) return 'no workspace folder is open';
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink()) {
      if (!allowSymlink) return 'it is a symbolic link';
    } else if (!st.isFile()) {
      return 'it is not a regular file';
    }
    if (!resolvesUnder(root, path.dirname(filePath))) return 'its folder resolves outside the workspace';
    if (!st.isSymbolicLink() && !resolvesUnder(root, filePath)) return 'it resolves outside the workspace';
    return undefined;
  } catch (err) {
    return `it could not be checked (${err instanceof Error ? err.message : err})`;
  }
}

// ── bulk / file actions ─────────────────────────────────────────────────────

/** Accept every pending file, or only `only` when given (the files the user was shown). */
export async function acceptAllFiles(
  stateManager: StateManager,
  onStateChanged: () => void,
  only?: string[]
): Promise<void> {
  const targets = only ?? Array.from(stateManager.getAllFiles().keys());
  for (const filePath of targets) {
    acceptFileByPath(stateManager, filePath, () => {});
  }
  onStateChanged();
}

/**
 * Discard every pending file, or only `only` when given. The panel passes the list the user
 * confirmed, so a file that arrives while the dialog is open is not discarded unseen.
 */
export async function discardAllFiles(
  stateManager: StateManager,
  fileWatcher: FileWatcher,
  onStateChanged: () => void,
  only?: string[]
): Promise<void> {
  const failed: string[] = [];
  const targets = only ?? Array.from(stateManager.getAllFiles().entries())
    .filter(([, s]) => s.status === 'reviewing')
    .map(([fp]) => fp);
  for (const filePath of targets) {
    try {
      await discardFileByPath(stateManager, fileWatcher, filePath, () => {});
    } catch (err) {
      log(`discardAllFiles: failed to restore ${filePath}: ${err}`);
      failed.push(path.basename(filePath));
    }
  }
  if (failed.length > 0) {
    void vscode.window.showWarningMessage(
      `hunkwise: ${failed.length} file(s) were not discarded: ${failed.slice(0, 5).join(', ')}${failed.length > 5 ? ', …' : ''}. See Output › Hunkwise.`
    );
  }
  onStateChanged();
}

export function acceptFileByPath(
  stateManager: StateManager,
  filePath: string,
  onStateChanged: () => void
): void {
  if (!stateManager.getFile(filePath)) return;
  if (refuseIfDirty(filePath, 'accept it')) return;
  const basename = path.basename(filePath);
  let st: fs.Stats | undefined;
  try { st = fs.lstatSync(filePath); } catch { /* missing: handled below */ }
  if (st?.isSymbolicLink()) {
    void vscode.window.showWarningMessage(
      `hunkwise: ${basename} is now a symbolic link. hunkwise will not store the file it points to; review it with your own version control.`
    );
    return;
  }
  // Only a regular text file within the size cap may become a baseline. Reading a FIFO would block
  // the extension host; binary or oversized content is never stored (audit L-3).
  if (st && (!st.isFile() || st.size > MAX_TRACKED_BYTES)) {
    void vscode.window.showWarningMessage(
      `hunkwise: ${basename} is no longer a regular text file under 5 MB, so it cannot be accepted here. Review it with your own version control.`
    );
    return;
  }
  if (!st) {
    // File was deleted — remove from tracking entirely
    log(`acceptFileByPath(${basename}): file not on disk, removeFile`);
    stateManager.removeFile(filePath);
  } else {
    // File exists (possibly empty) — accept current content as new baseline
    const content = fs.readFileSync(filePath, 'utf-8');
    if (!isTrackableText(content)) {
      void vscode.window.showWarningMessage(
        `hunkwise: ${basename} now contains binary data, so it cannot be accepted here. Review it with your own version control.`
      );
      return;
    }
    log(`acceptFileByPath(${basename}): file exists, exitReviewing with content.len=${content.length}`);
    stateManager.exitReviewing(filePath, content);
  }
  onStateChanged();
}

export async function discardFileByPath(
  stateManager: StateManager,
  fileWatcher: FileWatcher,
  filePath: string,
  onStateChanged: () => void
): Promise<void> {
  const fileState = stateManager.getFile(filePath);
  if (!fileState) return;
  if (fileState.baseline !== null && fs.existsSync(filePath) && findDoc(filePath)?.isDirty) {
    throw new Error(`${path.basename(filePath)} has unsaved changes; save or revert them first`);
  }
  let present = false;
  try { fs.lstatSync(filePath); present = true; } catch { /* missing */ }
  if (present) {
    // New file → Trash (a link itself may be trashed); existing file → overwritten in place.
    const reason = unsafeWriteReason(filePath, fileState.baseline === null);
    if (reason) throw new Error(`refusing to change ${path.basename(filePath)}: ${reason}`);
  }

  fileWatcher.markSelfEdit(filePath);
  try {
    if (fileState.baseline === null) {
      // New file (didn't exist before) — move it to the Trash
      if (fs.existsSync(filePath)) {
        await moveToTrash(filePath);
      }
    } else if (!fs.existsSync(filePath)) {
      // File was deleted — restore from baseline, but never write outside the workspace
      if (!isSafeRestoreTarget(filePath)) {
        throw new Error(`refusing to restore ${filePath}: target resolves outside the workspace or already exists`);
      }
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, fileState.baseline, { encoding: 'utf-8', flag: 'wx' });
      await vscode.window.showTextDocument(vscode.Uri.file(filePath));
    } else {
      // Existing file (possibly existed as empty) — replace content with the baseline and save
      const uri = vscode.Uri.file(filePath);
      const doc = await vscode.workspace.openTextDocument(uri);
      const edit = new vscode.WorkspaceEdit();
      const fullRange = new vscode.Range(
        new vscode.Position(0, 0),
        new vscode.Position(doc.lineCount - 1, doc.lineAt(doc.lineCount - 1).text.length)
      );
      edit.replace(uri, fullRange, fileState.baseline);
      if (!(await vscode.workspace.applyEdit(edit))) throw new Error(`could not edit ${path.basename(filePath)}`);
      if (!(await doc.save())) throw new Error(`could not save ${path.basename(filePath)}`);
    }
  } finally {
    fileWatcher.clearSelfEdit(filePath);
  }
  if (fileState.baseline === null) {
    // Discarding a new file means it was deleted — remove from tracking
    stateManager.removeFile(filePath);
  } else {
    stateManager.exitReviewing(filePath);
  }
  onStateChanged();
}


export function acceptHunk(
  stateManager: StateManager,
  filePath: string,
  id: string,
  onStateChanged: () => void,
  source: string = 'unknown'
): void {
  const basename = path.basename(filePath);
  log(`acceptHunk(${basename}): hunkId=${id}, source=${source}`);

  const fileState = stateManager.getFile(filePath);
  if (!fileState) { log(`acceptHunk(${basename}): no fileState, skip`); return; }

  const doc = findDoc(filePath);
  if (!doc) { log(`acceptHunk(${basename}): no doc found, skip`); return; }
  // The buffer becomes the new baseline: never fold the user's unsaved edits into it
  if (refuseIfDirty(filePath, 'accept this change')) return;
  const baselineStr = fileState.baseline ?? '';
  log(`acceptHunk(${basename}): doc.scheme=${doc.uri.scheme}, doc.len=${doc.getText().length}, baseline.len=${baselineStr.length}`);

  const hunks = computeHunks(fileState.baseline, doc.getText());
  log(`acceptHunk(${basename}): total hunks=${hunks.length}`);
  const hunk = hunks.find(h => hunkId(h) === id);
  if (!hunk) {
    log(`acceptHunk(${basename}): hunk not found, skip`);
    void vscode.window.showInformationMessage(`hunkwise: that change in ${basename} was modified after it was shown. Nothing was accepted; please review it again.`);
    return;
  }

  const originalNewStart = hunk.newStart;

  const currentLines = doc.getText().split('\n');
  const baselineLines = baselineStr.split('\n');
  const newBaseline = [
    ...baselineLines.slice(0, hunk.oldStart - 1),
    ...currentLines.slice(hunk.newStart - 1, hunk.newStart - 1 + hunk.newLines),
    ...baselineLines.slice(hunk.oldStart - 1 + hunk.oldLines),
  ].join('\n');

  const remainingHunks = computeHunks(newBaseline, doc.getText());
  log(`acceptHunk(${basename}): remainingHunks=${remainingHunks.length}`);
  if (remainingHunks.length === 0) {
    log(`acceptHunk(${basename}): last hunk, exitReviewing`);
    stateManager.exitReviewing(filePath, doc.getText());
  } else {
    stateManager.setFile(filePath, { status: 'reviewing', baseline: newBaseline });
    revealNextHunk(filePath, remainingHunks, originalNewStart);
  }
  onStateChanged();
  log(`acceptHunk(${basename}): done`);
}

/** Reveal the next hunk in the editor after an accept/discard operation. */
function revealNextHunk(filePath: string, remainingHunks: ReturnType<typeof computeHunks>, originalNewStart: number): void {
  const editor = vscode.window.visibleTextEditors.find(e => e.document.uri.fsPath === filePath);
  if (!editor) return;

  // Find the first remaining hunk at or after the original position
  const next = remainingHunks.find(h => h.newStart >= originalNewStart) ?? remainingHunks[0];
  if (!next) return;

  const pos = new vscode.Position(Math.max(0, next.newStart - 1), 0);
  editor.selection = new vscode.Selection(pos, pos);
  editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
}

export async function discardHunk(
  stateManager: StateManager,
  fileWatcher: FileWatcher,
  filePath: string,
  id: string,
  onStateChanged: () => void,
  source: string = 'unknown'
): Promise<void> {
  const basename = path.basename(filePath);
  log(`discardHunk(${basename}): hunkId=${id}, source=${source}`);

  const fileState = stateManager.getFile(filePath);
  if (!fileState) { log(`discardHunk(${basename}): no fileState, skip`); return; }
  // discardHunk saves the whole document: refuse rather than persist unrelated unsaved edits
  if (refuseIfDirty(filePath, 'discard this change')) return;
  const unsafe = unsafeWriteReason(filePath);
  if (unsafe) {
    log(`discardHunk(${basename}): refused, ${unsafe}`);
    void vscode.window.showWarningMessage(`hunkwise: not discarding in ${basename}: ${unsafe}. Review it with your own version control.`);
    return;
  }

  const uri = vscode.Uri.file(filePath);
  const doc = await vscode.workspace.openTextDocument(uri);

  const allHunks = computeHunks(fileState.baseline, doc.getText());
  log(`discardHunk(${basename}): total hunks=${allHunks.length}`);
  const hunk = allHunks.find(h => hunkId(h) === id);
  if (!hunk) {
    log(`discardHunk(${basename}): hunk not found, skip`);
    void vscode.window.showInformationMessage(`hunkwise: that change in ${basename} was modified after it was shown. Nothing was discarded; please review it again.`);
    return;
  }

  if (fileState.baseline === null) {
    // A new file is a single hunk covering all of it. Move the file to the Trash intact rather
    // than emptying it first, so a file wrongly treated as new can still be recovered (audit M-3).
    log(`discardHunk(${basename}): new file, moving to Trash intact`);
    fileWatcher.markSelfEdit(filePath);
    try {
      if (fs.existsSync(filePath)) await moveToTrash(filePath);
    } catch (err) {
      log(`discardHunk(${basename}): move to Trash failed: ${err}`);
      void vscode.window.showErrorMessage(`hunkwise: could not move ${basename} to the Trash; the file was kept.`);
      return;
    } finally {
      fileWatcher.clearSelfEdit(filePath);
    }
    stateManager.removeFile(filePath);
    onStateChanged();
    return;
  }

  const originalNewStart = hunk.newStart;

  const baselineStr = fileState.baseline ?? '';
  const baselineLines = baselineStr.split('\n');
  const originalLines = baselineLines.slice(hunk.oldStart - 1, hunk.oldStart - 1 + hunk.oldLines);

  const startPos = new vscode.Position(hunk.newStart - 1, 0);
  let endPos: vscode.Position;
  if (hunk.newLines === 0) {
    endPos = startPos;
  } else {
    const lastNewLine = hunk.newStart - 1 + hunk.newLines - 1;
    endPos = lastNewLine < doc.lineCount - 1
      ? new vscode.Position(lastNewLine + 1, 0)
      : new vscode.Position(lastNewLine, doc.lineAt(lastNewLine).text.length);
  }

  const replacement = originalLines.length > 0 ? originalLines.join('\n') + '\n' : '';
  log(`discardHunk(${basename}): replacing lines ${startPos.line}-${endPos.line} with ${originalLines.length} original lines`);

  fileWatcher.markSelfEdit(filePath);
  try {
    const edit = new vscode.WorkspaceEdit();
    edit.replace(uri, new vscode.Range(startPos, endPos), replacement);
    const applied = await vscode.workspace.applyEdit(edit);
    log(`discardHunk(${basename}): applyEdit=${applied}`);
    if (!applied) {
      log(`discardHunk(${basename}): applyEdit failed, aborting`);
      return;
    }
    const saved = findDoc(filePath);
    if (saved && !(await saved.save())) {
      log(`discardHunk(${basename}): save failed`);
      void vscode.window.showErrorMessage(`hunkwise: could not save ${basename} after discarding a change.`);
      return;
    }
    log(`discardHunk(${basename}): saved, doc.scheme=${saved?.uri.scheme ?? 'N/A'}, doc.len=${saved?.getText().length ?? 'N/A'}`);
    const currentText = saved?.getText() ?? doc.getText();
    const remainingHunks = computeHunks(fileState.baseline, currentText);
    log(`discardHunk(${basename}): remainingHunks=${remainingHunks.length}`);
    if (remainingHunks.length === 0) {
      if (fileState.baseline === null && fs.existsSync(filePath)) {
        // New file (didn't exist before) fully discarded — move it to the Trash
        log(`discardHunk(${basename}): new file fully discarded, moving to Trash`);
        try {
          await moveToTrash(filePath);
        } catch (err) {
          log(`discardHunk(${basename}): move to Trash failed: ${err}`);
          void vscode.window.showErrorMessage(`hunkwise: could not move ${basename} to the Trash; the file was kept.`);
          return;
        }
      }
      log(`discardHunk(${basename}): no hunks left, exitReviewing`);
      stateManager.exitReviewing(filePath);
    } else {
      revealNextHunk(filePath, remainingHunks, originalNewStart);
    }
    onStateChanged();
    log(`discardHunk(${basename}): done`);
  } finally {
    fileWatcher.clearSelfEdit(filePath);
  }
}
