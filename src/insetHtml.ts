import { randomBytes } from 'crypto';

/** Escape text for HTML element content and quoted attribute values. */
export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function makeNonce(): string {
  return randomBytes(18).toString('base64');
}

/** Red "removed lines" inset. Static HTML: scripts are disabled for this webview. */
export function buildDeletedHtml(lines: string[], tabSize: number): string {
  const rows = lines.map(l => `<div class="line">${escapeHtml(l)}</div>`).join('');
  const safeTab = Number.isFinite(tabSize) && tabSize > 0 ? Math.floor(tabSize) : 4;
  return `<!DOCTYPE html><html style="background:var(--vscode-diffEditor-removedLineBackground,rgba(255,0,0,0.1))"><head>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
<style>
* { box-sizing: border-box; margin: 0; padding: 0; }
html, body { height: 100%; overflow: hidden; }
body {
  background: var(--vscode-diffEditor-removedLineBackground, rgba(255,0,0,0.1));
  color: var(--vscode-editor-foreground);
  font-family: var(--vscode-editor-font-family, monospace);
  font-size: var(--vscode-editor-font-size, 13px);
  line-height: var(--vscode-editor-line-height, 1.5);
}
.line { white-space: pre; overflow: hidden; text-overflow: ellipsis; tab-size: ${safeTab}; }
</style>
</head><body>${rows}</body></html>`;
}

/**
 * Accept / Discard action bar. Contains no file path, hunk id or other workspace data: the
 * extension binds each inset to its hunk on the host side, and the script only reports which
 * button was pressed. The script runs under a per-render nonce, so injected markup cannot run
 * script (audit M-5: upstream embedded the file path in an inline script under 'unsafe-inline').
 */
export function buildActionsHtml(): string {
  const nonce = makeNonce();
  return `<!DOCTYPE html><html><head>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
* { box-sizing: border-box; margin: 0; padding: 0; }
html, body { height: 100%; overflow: visible; }
body { background: transparent; position: relative; }
.bar {
  position: absolute;
  top: 3px; left: 4px;
  display: flex; align-items: center; gap: 4px;
}
button {
  background: var(--vscode-button-secondaryBackground, #3a3d41);
  color: var(--vscode-button-secondaryForeground, #cccccc);
  border: 1px solid var(--vscode-button-border, rgba(128,128,128,0.4));
  border-radius: 2px;
  padding: 0 6px; font-size: 10px;
  font-family: var(--vscode-font-family, sans-serif);
  cursor: pointer; height: 20px; line-height: 1;
  display: inline-flex; align-items: center; white-space: nowrap;
}
button:hover { background: var(--vscode-button-secondaryHoverBackground, #45494e); }
.btn-accept {
  background: #2a7d3a;
  color: #d4f0da;
  border-color: rgba(63,185,80,0.3);
}
.btn-accept:hover { background: #256b31; }
.btn-discard {
  background: rgba(248,81,73,0.08);
  color: #c97d7a;
  border-color: rgba(248,81,73,0.25);
}
.btn-discard:hover { background: rgba(248,81,73,0.15); }
</style>
</head><body>
<div class="bar">
<button class="btn-accept" id="accept">✓ Accept</button>
<button class="btn-discard" id="discard">↺ Discard</button>
</div>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
document.getElementById('accept').addEventListener('click', () => vscode.postMessage({ command: 'accept' }));
document.getElementById('discard').addEventListener('click', () => vscode.postMessage({ command: 'discard' }));
</script>
</body></html>`;
}
