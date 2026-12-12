// Regression tests for audit M-1 (secrets captured despite being ignored) and L-4 (worktrees).
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import ignoreLib from 'ignore';
import {
  PROTECTED_IGNORE_PATTERNS,
  collectExternalIgnoreRules,
  rebaseAncestorRules,
  resolveGitLocation,
} from '../ignoreRules';

describe('PROTECTED_IGNORE_PATTERNS', () => {
  const m = ignoreLib().add([...PROTECTED_IGNORE_PATTERNS]);

  for (const p of [
    '.env', '.env.local', '.env.production', 'packages/api/.env', 'config/.env.mainnet',
    'deployer.pem', 'keys/validator.key', 'wallet.p12', 'keystore/UTC--2024', 'keystores/a.json',
    'id_rsa', 'id_ed25519', 'id_ed25519.pub', '.secret', '.secrets', 'prod.secret',
    '.npmrc', '.netrc', '.pgpass', '.git-credentials', 'mnemonic.txt', '.mnemonic', 'vault.kdbx',
    '.vscode/hunkwise/git/config', '.vscode/hunkwise/settings.json',
  ]) {
    it(`ignores ${p}`, () => assert.ok(m.ignores(p)));
  }

  for (const p of ['.env.example', '.env.sample', '.env.template', 'src/Vault.sol', 'foundry.toml', 'README.md', 'scripts/key.ts', '.vscode/settings.json']) {
    it(`does not ignore ${p}`, () => assert.ok(!m.ignores(p)));
  }
});

describe('rebaseAncestorRules', () => {
  it('keeps unanchored patterns as-is', () => {
    assert.equal(rebaseAncestorRules('.env\n*.log\nbuild/\n!keep.log', 'packages/app'), '.env\n*.log\nbuild/\n!keep.log');
  });

  it('re-anchors patterns under the workspace and drops the rest', () => {
    const out = rebaseAncestorRules('/packages/app/secrets/\n/packages/other/x\npackages/app/dist\n/top.txt', 'packages/app');
    assert.equal(out, '/secrets/\n/dist');
  });

  it('ignores everything when the workspace itself is ignored', () => {
    assert.equal(rebaseAncestorRules('/packages/app', 'packages/app'), '*');
    assert.equal(rebaseAncestorRules('packages/app/**', 'packages/app'), '*');
  });

  it('keeps ** patterns and anchors rules at the repo root when there is no prefix', () => {
    assert.equal(rebaseAncestorRules('**/out\n/root-only\na/b', ''), '**/out\n/root-only\n/a/b');
  });

  it('skips comments and blank lines', () => {
    assert.equal(rebaseAncestorRules('# c\n\n  \n.env  ', 'x'), '.env');
  });
});

describe('collectExternalIgnoreRules / resolveGitLocation', () => {
  let repo: string;
  before(() => {
    repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hw-ign-')));
    fs.mkdirSync(path.join(repo, '.git', 'info'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    fs.writeFileSync(path.join(repo, '.git', 'info', 'exclude'), 'local-notes.md\n/packages/app/private/\n');
    fs.writeFileSync(path.join(repo, '.gitignore'), '.env\n/packages/app/generated/\n');
    fs.mkdirSync(path.join(repo, 'packages', 'app'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'packages', '.gitignore'), 'deploy-*.json\n');
  });
  after(() => fs.rmSync(repo, { recursive: true, force: true }));

  it('applies ancestor .gitignore and info/exclude to a subfolder workspace', () => {
    const wsRoot = path.join(repo, 'packages', 'app');
    const m = ignoreLib();
    for (const r of collectExternalIgnoreRules(wsRoot)) m.add(r);
    assert.ok(m.ignores('.env'), 'root .gitignore .env');
    assert.ok(m.ignores('config/.env'), 'unanchored applies at depth');
    assert.ok(m.ignores('generated/abi.json'), 're-anchored root rule');
    assert.ok(m.ignores('private/key.txt'), 'info/exclude rule');
    assert.ok(m.ignores('local-notes.md'), 'info/exclude unanchored');
    assert.ok(m.ignores('deploy-mainnet.json'), 'intermediate .gitignore');
    assert.ok(!m.ignores('src/Vault.sol'));
  });

  it('at the repo root, includes info/exclude but not the root .gitignore (read separately)', () => {
    const rules = collectExternalIgnoreRules(repo).join('\n');
    assert.match(rules, /local-notes\.md/);
    assert.doesNotMatch(rules, /\.env/);
  });

  it('returns nothing outside a repository', () => {
    const lone = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-lone-'));
    // Only meaningful if the temp dir is not itself inside a git repository
    if (!resolveGitLocation(lone)) assert.deepEqual(collectExternalIgnoreRules(lone), []);
    fs.rmSync(lone, { recursive: true, force: true });
  });

  it('resolves a linked worktree (.git file) to its own HEAD and the shared info dir', () => {
    const common = path.join(repo, '.git');
    const wtGit = path.join(common, 'worktrees', 'feature');
    fs.mkdirSync(wtGit, { recursive: true });
    fs.writeFileSync(path.join(wtGit, 'HEAD'), 'ref: refs/heads/feature\n');
    fs.writeFileSync(path.join(wtGit, 'commondir'), '../..\n');
    const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-wt-'));
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${wtGit}\n`);
    const loc = resolveGitLocation(wt)!;
    assert.equal(loc.repoRoot, path.resolve(wt));
    assert.equal(loc.gitDir, wtGit);
    assert.equal(loc.commonDir, common);
    assert.match(collectExternalIgnoreRules(wt).join('\n'), /local-notes\.md/);
    fs.rmSync(wt, { recursive: true, force: true });
  });
});
