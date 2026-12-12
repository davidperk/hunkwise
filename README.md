# hunkwise

<!-- markdownlint-disable MD033 -->
<p align="center">
  <img src="media/icon.png" width="128" alt="hunkwise logo">
</p>

<p align="center"><em>Your future self will thank you. Or blame you. It depends on the diff.</em></p>
<!-- markdownlint-enable MD033 -->

Per-hunk Accept/Discard for any file change in VSCode.

AI coding tools like [Claude Code](https://docs.anthropic.com/en/docs/claude-code), [OpenCode](https://github.com/anomalyco/opencode), and other CLI/plugin-based assistants lack a native IDE — unlike Cursor, Windsurf, or Copilot, they have no built-in way to review changes hunk by hunk.

**hunkwise** fills that gap by bringing per-hunk review controls directly into VSCode for any external file change.

![snapshot](media/snapshot.png)

## Features

- Tracks file changes from any source (AI tools, scripts, manual edits)
- Per-hunk `✓ Accept | ↺ Discard` controls inline in the editor
- Added lines highlighted in green, removed lines highlighted in red
- Sidebar panel lists all pending files with hunk details and batch actions
- New files and deleted files are tracked and displayed
- State persisted across VSCode restarts via a private, hardened git object store kept outside your project
- Respects `.gitignore` (including ancestor `.gitignore` files and `.git/info/exclude`) and custom ignore patterns
- Never tracks common secret files (`.env*`, keys, keystores, mnemonics, credential files)

> **This is a security-hardened fork of hunkwise 0.0.29.** See [`SECURITY-HARDENING.md`](SECURITY-HARDENING.md) for what changed and why.

## Installation

hunkwise uses a [proposed VSCode API](https://code.visualstudio.com/api/advanced-topics/using-proposed-api) (`editorInsets`) and cannot be installed from the marketplace.

Build the `.vsix` in a disposable environment from a pinned commit, review it, then install it into a dedicated VS Code profile. The procedure is in [`skills/install-hunkwise/SKILL.md`](skills/install-hunkwise/SKILL.md). Do not install from an unpinned branch, and do not let an AI tool run the procedure unattended.

hunkwise is disabled in Restricted Mode: it only runs in workspaces you have marked as trusted.

## Usage

### Enable hunkwise

Click **Enable** in the hunkwise sidebar panel. hunkwise will snapshot all current workspace files as baselines.

### Automatic tracking

Once enabled, any external tool (AI assistant, script, etc.) that writes to a file will automatically trigger review mode for that file.

### Reviewing changes

- Click `✓` or `↺` above each hunk in the editor
- Use the **hunkwise** sidebar panel to:
  - See all files with pending changes
  - Accept or discard individual hunks
  - Accept or discard all changes in a file
  - Accept or discard all changes across all files
- Click a file name in the panel to open it
- Deleted files show a diff view with the original content

### Disable hunkwise

Open **Settings** (gear icon in the panel title bar) and click **Disable** at the bottom. All tracked state is cleared.

### Tip: Stack with Chat panel

You can drag both the hunkwise panel and the Claude Code panel into the Chat panel to stack them as tabs in the same panel group — keeping Claude Code chat and hunk review at a glance.

## Commands

| Command | Description |
| ------- | ----------- |
| `hunkwise: Enable` | Enable hunkwise and snapshot the workspace |
| `hunkwise: Disable` | Disable hunkwise and clear all state |
| `hunkwise: Settings` | Open the settings panel |
| `hunkwise: Delete Stored Baselines (All Workspaces)` | Delete every workspace's stored baselines and settings |

## Settings

Settings are stored in VS Code's per-workspace extension storage (outside your project, `…/workspaceStorage/<id>/molon.hunkwise/settings.json`) and can be changed via the settings panel:

| Setting | Default | Description |
| ------- | ------- | ----------- |
| `ignorePatterns` | `[".git"]` | Glob patterns to exclude from tracking |
| `respectGitignore` | `true` | Whether to honor `.gitignore` rules |
| `clearOnBranchSwitch` | `false` | When the git branch changes, adopt the checked-out files as baselines. Files already under review keep their pending changes |

## Your project is not modified

hunkwise stores nothing inside your workspace and does not edit your `.gitignore`. A `.vscode/hunkwise/` directory left by upstream hunkwise ≤ 0.0.29 (or committed to a repository) is never read or executed. hunkwise shows a one-time warning so you can inspect and delete it.

## How it works

### Baseline tracking

When hunkwise is enabled, it snapshots the workspace's text files into a private git object store in VS Code's per-workspace extension storage. This store holds **baselines**: the content of each file at the moment hunkwise starts tracking. Binary files, files over 5 MB, symlinks and protected secret files are not tracked.

The store is hardened:

- It lives outside the workspace, so a repository cannot plant hooks or config in it.
- Baselines live only in git's index. There are no commits, refs or reflogs, so no hooks run and no signing is attempted.
- Every git call runs with no global or system config, hooks disabled, fsmonitor disabled, and an empty work tree.
- Superseded and removed baselines are pruned, so old file contents cannot be recovered from the store.

Requires git ≥ 2.32.

When an external tool modifies a file, hunkwise diffs the current content against the stored baseline to produce hunks. Accepting a hunk updates the baseline; discarding a hunk restores the baseline content.

### External vs manual change detection

hunkwise distinguishes between:

- **External changes** (AI tools, scripts): Detected when the file content on disk differs from the open editor buffer. These trigger review mode with inline hunks.
- **Manual edits** (user typing in VSCode): The editor buffer matches the disk content after save. These silently update the baseline — no hunks shown.

This means you can freely edit files while hunkwise is enabled, and only tool-generated changes will produce hunks.

### File rename and delete handling

- **Manual rename** (via VSCode explorer/API): hunkwise migrates the baseline to the new path. No spurious deletion hunk is shown.
- **Manual delete** (via VSCode explorer/API): hunkwise removes the baseline. No deletion hunk is shown.
- **External delete** (tool deletes a file): Shows a deletion hunk so you can review and restore if needed.

### Ignore rules

Files can be excluded from tracking via two mechanisms:

1. **Protected patterns**: always on and shown locked in the settings panel. They cover `.env*` (except `.env.example`/`.sample`/`.template`), `*.pem`, `*.key`, `*.p12`, `*.pfx`, keystores, SSH keys, `.npmrc`, `.netrc`, `.pgpass`, `.git-credentials`, mnemonic files, `*.secret`, and the legacy `.vscode/hunkwise/` directory.
2. **ignorePatterns** in settings: custom patterns (default `[".git"]`, plus `".DS_Store"` on macOS).
3. **`.gitignore`**: when `respectGitignore` is true (the default), hunkwise honours workspace `.gitignore` files, `.gitignore` files in parent directories up to the repository root, and `.git/info/exclude`.

When ignore rules change (`.gitignore` modified, or patterns updated via settings), hunkwise automatically:

- Removes baselines for files that are now ignored
- Adds baselines for files that are newly allowed

### State persistence

All baseline data is stored in the private store and survives VS Code restarts. On reactivation, hunkwise reads baselines from the index (`git ls-files` + `git cat-file blob :0:<path>`) to restore in-memory state. If the store cannot be read, hunkwise reports an error. It does not treat every file as new.

### Destructive actions

- **Accept All** and **Discard All** ask for confirmation.
- Discarding a new file moves it to the Trash rather than deleting it.
- Accept and discard refuse to run on a file with unsaved editor changes.
- Hunk actions are bound to the hunk's content: if a change is modified after it was displayed, the click does nothing and asks you to review again.

## Development

```bash
npm run compile          # compile TypeScript
npm run watch            # watch mode
npm test                 # run unit tests (node:test runner)
npm run test:integration # run VSCode integration tests
```

Unit tests cover `diffEngine`, `hunkwiseGit` (including the hardening regressions), `insetHtml`, `ignoreRules` and `trackable`. They run with Node's built-in test runner and require no additional dependencies.

Integration tests run in a real VSCode extension host via `@vscode/test-cli` and cover rename/delete handling, .gitignore sync, file watching, and enable/disable lifecycle.
