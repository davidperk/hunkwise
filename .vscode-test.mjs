import { defineConfig } from '@vscode/test-cli';
import fs from 'fs';
import os from 'os';
import path from 'path';

const TEST_DIR = 'out-integration/test/integration';

// Run the suites in a fixed (alphabetical) order. A bare glob follows the filesystem's order,
// which differs between macOS and Linux.
const files = fs.existsSync(TEST_DIR)
  ? fs.readdirSync(TEST_DIR).filter(f => f.endsWith('.test.js')).sort().map(f => path.join(TEST_DIR, f))
  : `${TEST_DIR}/**/*.test.js`;

// A fresh workspace outside this repository. Inside it, the repo's own .gitignore (which lists the
// old in-repo test workspace) applies as an ancestor rule, and hunkwise would ignore every file.
const workspaceFolder = process.env.HUNKWISE_TEST_WORKSPACE
  || fs.mkdtempSync(path.join(os.tmpdir(), 'hunkwise-it-'));

// HUNKWISE_VSCODE_PATH points at a local VS Code build (e.g. Insiders); otherwise the runner
// downloads the current stable build.
const vscodePath = process.env.HUNKWISE_VSCODE_PATH;

export default defineConfig({
  files,
  workspaceFolder,
  ...(vscodePath ? { useInstallation: { fromPath: vscodePath } } : {}),
  launchArgs: [
    '--enable-proposed-api=molon.hunkwise',
    '--disable-extensions',
    // Keep VS Code's built-in git integration out of the run: it would launch git on its own
    '--disable-extension', 'vscode.git',
    '--disable-extension', 'vscode.git-base',
    '--disable-extension', 'vscode.github',
    '--disable-gpu',
    // Chromium refuses to start as root (e.g. in a CI container) without this
    ...(process.getuid && process.getuid() === 0 ? ['--no-sandbox'] : []),
  ],
  mocha: {
    timeout: 30000,
  },
});
