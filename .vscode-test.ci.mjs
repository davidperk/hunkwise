import { defineConfig } from '@vscode/test-cli';
import fs from 'fs';
import path from 'path';

const TEST_DIR = 'out-integration/test/integration';
// HUNKWISE_TEST_SORTED=1 runs the test files in alphabetical order. The glob's order follows the
// filesystem (reverse-alphabetical on ext4 here), and some suites leak in-memory settings to later ones.
const files = process.env.HUNKWISE_TEST_SORTED
  ? fs.readdirSync(TEST_DIR).filter(f => f.endsWith('.test.js')).sort().map(f => path.join(TEST_DIR, f))
  : `${TEST_DIR}/**/*.test.js`;

// CI/headless config: uses a locally installed VS Code (no download) and disables
// built-in git extensions so only hunkwise launches git.
export default defineConfig({
  files,
  // HUNKWISE_TEST_WORKSPACE lets the suite run on a folder outside this repository: the repo's own
  // .gitignore ignores src/test/integration/workspace/, and hunkwise honours ancestor .gitignores.
  workspaceFolder: process.env.HUNKWISE_TEST_WORKSPACE || 'src/test/integration/workspace',
  useInstallation: { fromPath: '/usr/share/code/code' },
  launchArgs: [
    '--enable-proposed-api=molon.hunkwise',
    '--disable-extensions',
    '--disable-extension', 'vscode.git',
    '--disable-extension', 'vscode.git-base',
    '--disable-extension', 'vscode.github',
    '--disable-gpu',
    // Running as root in a container: Chromium refuses to start without this.
    ...(process.getuid && process.getuid() === 0 ? ['--no-sandbox'] : []),
  ],
  mocha: { timeout: 30000 },
});
