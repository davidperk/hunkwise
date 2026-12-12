import * as fs from 'fs';
import * as path from 'path';

/**
 * Always excluded from tracking, regardless of settings or .gitignore, so secrets are never copied
 * into the baseline store (audit M-1). Shown as locked rules in the settings panel. The trade-off
 * is that hunkwise does not review changes to these files.
 */
export const PROTECTED_IGNORE_PATTERNS: readonly string[] = [
  // Legacy in-workspace store from upstream hunkwise <= 0.0.29: never read, never tracked.
  '.vscode/hunkwise/',
  '.env', '.env.*', '!.env.example', '!.env.sample', '!.env.template',
  '*.pem', '*.key', '*.p12', '*.pfx', '*.jks', '*.keystore', '*.kdbx', '*.gpg',
  'id_rsa*', 'id_dsa*', 'id_ecdsa*', 'id_ed25519*',
  '.secret', '.secret.*', '.secrets', '.secrets.*', '*.secret',
  '.npmrc', '.pypirc', '.netrc', '.pgpass', '.git-credentials',
  'keystore/', 'keystores/', '.mnemonic', 'mnemonic.txt',
];

export interface GitLocation {
  /** Directory containing the `.git` entry. */
  repoRoot: string;
  /** Per-worktree git dir (holds HEAD). */
  gitDir: string;
  /** Shared git dir (holds info/exclude); differs from gitDir for linked worktrees. */
  commonDir: string;
}

function readCommonDir(gitDir: string): string {
  try {
    const rel = fs.readFileSync(path.join(gitDir, 'commondir'), 'utf-8').trim();
    if (rel) return path.resolve(gitDir, rel);
  } catch { /* not a linked worktree */ }
  return gitDir;
}

/**
 * Locate the project's git repository by walking up from `start`, the way git does, without
 * running git. Handles `.git` files (linked worktrees, submodules) as well as directories.
 */
export function resolveGitLocation(start: string): GitLocation | undefined {
  let dir = path.resolve(start);
  for (;;) {
    const dotGit = path.join(dir, '.git');
    let st: fs.Stats | undefined;
    try { st = fs.statSync(dotGit); } catch { st = undefined; }
    if (st?.isDirectory()) {
      return { repoRoot: dir, gitDir: dotGit, commonDir: readCommonDir(dotGit) };
    }
    if (st?.isFile()) {
      try {
        const m = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, 'utf-8'));
        if (m) {
          const gitDir = path.resolve(dir, m[1]);
          return { repoRoot: dir, gitDir, commonDir: readCommonDir(gitDir) };
        }
      } catch { /* unreadable .git file */ }
      return undefined;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * Re-express ignore rules written for an ancestor directory (an ancestor's .gitignore, or
 * .git/info/exclude when the workspace is a subfolder of the repository) relative to the
 * workspace root. `relFromAncestor` is the workspace's path relative to that ancestor, using '/'.
 *
 * - Unanchored patterns (no '/' except a trailing one) match at any depth and are kept as-is.
 * - Patterns starting with '**' are kept as-is.
 * - Anchored patterns under the workspace are re-anchored at the workspace root.
 * - A pattern that ignores the workspace directory itself becomes '*' (everything is ignored).
 * - Anchored patterns elsewhere, or with wildcards in the leading directories, are dropped. This can
 *   under-ignore in rare layouts; PROTECTED_IGNORE_PATTERNS is the backstop for secrets.
 */
export function rebaseAncestorRules(content: string, relFromAncestor: string): string {
  const prefix = relFromAncestor.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const out: string[] = [];
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.replace(/(?<!\\)\s+$/, '');
    if (!line || line.startsWith('#')) continue;
    const neg = line.startsWith('!');
    const pattern = neg ? line.slice(1) : line;
    const trailing = pattern.endsWith('/') ? '/' : '';
    const body = trailing ? pattern.slice(0, -1) : pattern;

    let rebased: string | undefined;
    if (!body.includes('/')) {
      rebased = pattern;
    } else {
      const anchoredBody = body.startsWith('/') ? body.slice(1) : body;
      if (anchoredBody.startsWith('**/')) {
        rebased = anchoredBody + trailing;
      } else if (!prefix) {
        rebased = '/' + anchoredBody + trailing;
      } else if (anchoredBody === prefix || anchoredBody === prefix + '/**') {
        rebased = neg ? undefined : '*';
      } else if (anchoredBody.startsWith(prefix + '/')) {
        rebased = '/' + anchoredBody.slice(prefix.length + 1) + trailing;
      }
    }
    if (rebased !== undefined) out.push((neg ? '!' : '') + rebased);
  }
  return out.join('\n');
}

/**
 * Ignore rules that apply to the workspace from outside it: `.gitignore` files in ancestor
 * directories up to the repository root, and the repository's `info/exclude`. Upstream hunkwise
 * read neither, so e.g. a `.env` ignored only at a monorepo root was captured (audit M-1).
 */
export function collectExternalIgnoreRules(workspaceRoot: string): string[] {
  const loc = resolveGitLocation(workspaceRoot);
  if (!loc) return [];
  const root = path.resolve(workspaceRoot);
  const rules: string[] = [];
  const relFrom = (dir: string) => path.relative(dir, root).split(path.sep).join('/');

  try {
    const exclude = fs.readFileSync(path.join(loc.commonDir, 'info', 'exclude'), 'utf-8');
    rules.push(rebaseAncestorRules(exclude, relFrom(loc.repoRoot)));
  } catch { /* no info/exclude */ }

  const ancestors: string[] = [];
  for (let dir = path.dirname(root); ; dir = path.dirname(dir)) {
    if (path.relative(loc.repoRoot, dir).startsWith('..')) break;
    ancestors.unshift(dir);
    if (dir === loc.repoRoot || path.dirname(dir) === dir) break;
  }
  for (const dir of ancestors) {
    try {
      rules.push(rebaseAncestorRules(fs.readFileSync(path.join(dir, '.gitignore'), 'utf-8'), relFrom(dir)));
    } catch { /* no .gitignore here */ }
  }
  return rules.filter(Boolean);
}
