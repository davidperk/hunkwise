import * as vscode from 'vscode';
import { StateManager } from './stateManager';
import { computeHunks, hunkId } from './diffEngine';
import { log } from './log';
import { buildActionsHtml, buildDeletedHtml } from './insetHtml';

// ── Added lines ──────────────────────────────────────────────────────────────
const addedLineDecoration = vscode.window.createTextEditorDecorationType({
  backgroundColor: new vscode.ThemeColor('diffEditor.insertedLineBackground'),
  isWholeLine: true,
});

// HTML builders live in insetHtml.ts (pure, unit-tested).

type InsetKind = 'deleted' | 'action';

interface HunkInset {
  inset: vscode.WebviewEditorInset;
  disposable: vscode.Disposable;
  disposeListener: vscode.Disposable;
  // Cache key: used to detect whether this inset can be reused
  cacheKey: string;
  disposed: boolean;
  html: string;
  // Host-side binding of an action inset to its hunk. Messages from the webview carry only the
  // button pressed; the file and hunk always come from here, never from the webview (audit M-5).
  filePath: string;
  hunkId: string;
}

function insetCacheKey(kind: InsetKind, afterLine: number, height: number): string {
  return `${kind}:${afterLine}:${height}`;
}

export class DecorationManager {
  // editorKey → ordered list of insets for that editor
  private insets: Map<string, HunkInset[]> = new Map();
  private onAction: ((command: 'accept' | 'discard', filePath: string, hunkId: string) => void) | undefined;

  constructor(
    private stateManager: StateManager,
    onAction?: (command: 'accept' | 'discard', filePath: string, hunkId: string) => void,
  ) {
    this.onAction = onAction;
  }

  refresh(editors?: readonly vscode.TextEditor[]): void {
    const targets = editors ?? vscode.window.visibleTextEditors;
    const diffPaths = this.diffEditorFilePaths();
    for (const editor of targets) {
      this.applyToEditor(editor, diffPaths);
    }
  }

  refreshActionBar(_editor: vscode.TextEditor): void { /* buttons live in insets */ }

  private disposeInsetList(list: HunkInset[]): void {
    for (const h of list) {
      h.disposeListener.dispose();
      h.disposable.dispose();
      if (!h.disposed) h.inset.dispose();
    }
  }

  /**
   * Collect file paths that are open in any diff tab (git, hunkwise, etc.).
   */
  private diffEditorFilePaths(): Set<string> {
    const paths = new Set<string>();
    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        if (tab.input instanceof vscode.TabInputTextDiff) {
          paths.add(tab.input.modified.fsPath);
        }
      }
    }
    return paths;
  }

  private applyToEditor(editor: vscode.TextEditor, diffPaths: Set<string>): void {
    const filePath = editor.document.uri.fsPath;
    const editorKey = editor.document.uri.toString();
    const fileState = this.stateManager.getFile(filePath);

    // Skip insets: in diff editors (viewColumn undefined), or when user disabled inline decorations
    const isInDiff = editor.viewColumn === undefined && diffPaths.has(filePath);
    const skipInsets = isInDiff || !this.stateManager.showInlineDecorations;

    if (!fileState || fileState.status !== 'reviewing' || skipInsets) {
      this.disposeInsetList(this.insets.get(editorKey) ?? []);
      this.insets.delete(editorKey);
      editor.setDecorations(addedLineDecoration, []);
      return;
    }

    const addedRanges: vscode.Range[] = [];
    const tabSize = editor.options.tabSize as number || 4;
    const parsed = computeHunks(fileState.baseline, editor.document.getText());

    // Build the desired inset specs first
    interface InsetSpec {
      kind: InsetKind;
      afterLine: number;
      height: number;
      html: string;
      hunkId: string;
    }
    const specs: InsetSpec[] = [];

    for (const hunk of parsed) {
      const id = hunkId(hunk);


      for (let i = 0; i < hunk.newLines; i++) {
        const lineIdx = hunk.newStart - 1 + i;
        if (lineIdx < editor.document.lineCount) {
          addedRanges.push(editor.document.lineAt(lineIdx).range);
        }
      }

      // ── Inset placement strategy ──
      //
      // Layout order (top → bottom):
      //   [deleted inset]   red lines showing removed content
      //   [green lines]     added lines in the actual document
      //   [action bar]      Accept / Discard buttons
      //
      // ── afterLine semantics ──
      // createWebviewTextEditorInset takes a 0-based line number.
      // Internally VSCode does +1 before storing as afterLineNumber (1-based).
      // afterLineNumber=0 means "above line 1" (file top).
      // So to place an inset above line 1 we must pass afterLine = -1.
      //
      // Normal case (newLines > 0):
      //   deleted → afterLine = newStart - 2  (just above the green block)
      //   action  → afterLine = newStart + newLines - 2  (just below the green block)
      //   Different afterLines, so push order doesn't matter.
      //
      // Pure deletion (newLines == 0):
      //   Both deleted and action use afterLine = newStart - 2 (same value).
      //   VSCode stacks insets at the same afterLine with the FIRST-pushed on TOP.
      //   So we push deleted first, then action, to render deleted above action.

      const hasDeletion = hunk.removedContent.length > 0;
      const hasAddition = hunk.newLines > 0;

      // afterLine for deleted inset: just above the green block (or above its insertion point)
      const deletedAfterLine = hunk.newStart - 2; // may be -1 when newStart==1, that's correct

      let actionAfterLine: number;
      if (hasAddition) {
        actionAfterLine = hunk.newStart + hunk.newLines - 2;
      } else {
        // Pure deletion: no green block. Action bar shares the same afterLine as the
        // deleted inset. VSCode stacks insets at the same afterLine with the first-pushed
        // on top, so we rely on push order below to place deleted above action.
        actionAfterLine = deletedAfterLine;
      }

      // When multiple insets share the same afterLine, VSCode stacks them so that
      // the FIRST pushed inset appears TOPMOST.  For the normal case (deletion above
      // green lines, action below), they have different afterLines so push order
      // doesn't matter.  For pure deletion (same afterLine), we push deleted first,
      // then action, so deleted renders above action.

      if (hasDeletion) {
        specs.push({
          kind: 'deleted',
          afterLine: Math.max(-1, deletedAfterLine),
          height: hunk.removedContent.length,
          html: buildDeletedHtml(hunk.removedContent, tabSize),
          hunkId: id,
        });
      }
      specs.push({
        kind: 'action',
        afterLine: actionAfterLine,
        height: 2,
        html: buildActionsHtml(),
        hunkId: id,
      });
    }

    // Reuse existing insets when cache keys match to avoid flicker
    const existing = this.insets.get(editorKey) ?? [];
    const nextInsets: HunkInset[] = [];

    for (let i = 0; i < specs.length; i++) {
      const spec = specs[i];
      const key = insetCacheKey(spec.kind, spec.afterLine, spec.height);
      const prev = existing[i];
      if (prev && prev.cacheKey === key && !prev.disposed) {
        // Same kind/position/height and still alive — reuse. Rebind to the current hunk; the
        // action bar's HTML is hunk-independent, so only deleted-lines content is re-rendered.
        prev.filePath = filePath;
        prev.hunkId = spec.hunkId;
        if (spec.kind === 'deleted' && prev.html !== spec.html) {
          prev.inset.webview.html = spec.html;
          prev.html = spec.html;
        }
        nextInsets.push(prev);
        existing[i] = undefined as any; // mark as consumed
      } else {
        // Position changed or inset was disposed by VSCode — recreate
        const created = this.makeInset(editorKey, editor, spec, filePath, key);
        if (created) nextInsets.push(created);
      }
    }

    // Dispose leftover insets not reused
    for (const leftover of existing) {
      if (leftover) {
        leftover.disposeListener.dispose();
        leftover.disposable.dispose();
        if (!leftover.disposed) leftover.inset.dispose();
      }
    }

    editor.setDecorations(addedLineDecoration, addedRanges);
    if (nextInsets.length > 0) {
      this.insets.set(editorKey, nextInsets);
    } else {
      this.insets.delete(editorKey);
    }
  }

  private makeInset(
    editorKey: string,
    editor: vscode.TextEditor,
    spec: { kind: InsetKind; afterLine: number; height: number; html: string; hunkId: string },
    filePath: string,
    cacheKey: string,
  ): HunkInset | undefined {
    try {
      // Only the action bar runs script; the deleted-lines inset (which renders file content)
      // gets no script at all. Neither may load local resources.
      const inset = (vscode.window as any).createWebviewTextEditorInset(
        editor, spec.afterLine, spec.height,
        { enableScripts: spec.kind === 'action', localResourceRoots: [] }
      ) as vscode.WebviewEditorInset;
      inset.webview.html = spec.html;
      const disposable = inset.webview.onDidReceiveMessage((msg: unknown) => {
        if (spec.kind !== 'action' || entry.disposed) return;
        const command = (msg as { command?: unknown } | null)?.command;
        if (command === 'accept' || command === 'discard') {
          this.onAction?.(command, entry.filePath, entry.hunkId);
        }
      });
      const entry: HunkInset = {
        inset, disposable, cacheKey, disposed: false,
        html: spec.html, filePath, hunkId: spec.hunkId,
        disposeListener: inset.onDidDispose(() => {
          entry.disposed = true;
          // Re-apply if editor is still visible so insets are immediately rebuilt
          const targetEditor = vscode.window.visibleTextEditors.find(
            e => e.document.uri.toString() === editorKey
          );
          if (targetEditor) this.applyToEditor(targetEditor, this.diffEditorFilePaths());
        }),
      };
      return entry;
    } catch (err) {
      log(`createWebviewTextEditorInset failed: ${err}`);
      return undefined;
    }
  }

  dispose(): void {
    addedLineDecoration.dispose();
    for (const list of this.insets.values()) {
      this.disposeInsetList(list);
    }
    this.insets.clear();
  }
}
