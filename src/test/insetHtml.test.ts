// Regression tests for audit M-5 (script injection into the Accept/Discard inset).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildActionsHtml, buildDeletedHtml, escapeHtml } from '../insetHtml';

function csp(html: string): string {
  const m = /http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(html);
  assert.ok(m, 'CSP meta tag present');
  return m![1];
}

describe('buildActionsHtml', () => {
  it('takes no workspace data at all', () => {
    assert.equal(buildActionsHtml.length, 0);
  });

  it('allows only nonce-tagged script, never unsafe-inline', () => {
    const html = buildActionsHtml();
    const policy = csp(html);
    assert.doesNotMatch(policy, /script-src[^;]*unsafe-inline/);
    const nonce = /script-src 'nonce-([A-Za-z0-9+/=]+)'/.exec(policy)?.[1];
    assert.ok(nonce, 'script-src uses a nonce');
    const scripts = html.match(/<script[^>]*>/g) ?? [];
    assert.equal(scripts.length, 1);
    assert.equal(scripts[0], `<script nonce="${nonce}">`);
  });

  it('uses a fresh nonce per render', () => {
    const a = /'nonce-([^']+)'/.exec(buildActionsHtml())![1];
    const b = /'nonce-([^']+)'/.exec(buildActionsHtml())![1];
    assert.notEqual(a, b);
  });

  it('posts only the command', () => {
    const html = buildActionsHtml();
    assert.match(html, /postMessage\(\{ command: 'accept' \}\)/);
    assert.match(html, /postMessage\(\{ command: 'discard' \}\)/);
    assert.doesNotMatch(html, /filePath|hunkId/);
  });
});

describe('buildDeletedHtml', () => {
  it('escapes removed lines and allows no script', () => {
    const payload = '</div></script><script>acquireVsCodeApi().postMessage({command:"accept"})</script><img src=x onerror=alert(1)>';
    const html = buildDeletedHtml([payload, '"\'&'], 4);
    assert.doesNotMatch(csp(html), /script-src/);
    assert.ok(!html.includes('<script'), 'no script element survives');
    assert.ok(!html.includes('<img'), 'no markup survives');
    assert.ok(html.includes('&lt;/script&gt;&lt;script&gt;'));
    assert.ok(html.includes('&quot;&#39;&amp;'));
  });

  it('sanitizes tab size', () => {
    assert.match(buildDeletedHtml(['x'], Number.NaN), /tab-size: 4;/);
    assert.match(buildDeletedHtml(['x'], 2), /tab-size: 2;/);
    assert.match(buildDeletedHtml(['x'], ('3;} body{display:none' as unknown) as number), /tab-size: 4;/);
  });
});

describe('escapeHtml', () => {
  it('escapes the five HTML-significant characters', () => {
    assert.equal(escapeHtml(`<a href="x" title='y'>&</a>`), '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;');
  });
});
