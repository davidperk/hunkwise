# Security hardening of hunkwise 0.0.29

This fork is based on upstream tag `v0.0.29` (`f02040ca59b7f9e9f9e890abdd390454ad3a1eee`). It fixes
the findings of an independent security audit of that release. Finding IDs (H-1, M-1 …) refer to
that audit.

## What changed

| Finding | Problem in 0.0.29 | Change | Files | Regression tests |
|---|---|---|---|---|
| **H-1** Code execution from a workspace-controlled git dir | Baselines lived in `<workspace>/.vscode/hunkwise/git`. A repository could ship that directory with hooks or `core.fsmonitor`, and hunkwise ran them on startup. | The store moved to `context.storageUri`, VS Code's per-workspace extension storage outside the workspace. `.vscode/hunkwise/` is never read; it is always ignored, and a one-time warning is shown if it exists. Every git call passes `-c core.hooksPath=/dev/null -c core.fsmonitor=false` and more (`HARDENING_ARGS`). `init --template=` creates no hook templates. The work tree is an empty dir inside storage. | `hunkwiseGit.ts`, `stateManager.ts`, `extension.ts`, `fileWatcher.ts`, `ignoreRules.ts` | `hunkwiseGitHardening.test.ts` (planted hooks, fsmonitor and filter never run); integration `lifecycle.test.ts` (planted store never executes) |
| **M-1** Persistent shadow copy, including secrets | Old baselines stayed recoverable through the reflog and amended commits. Only root `.gitignore` files were honoured. The store sat inside the project, where `git add -A` could commit it. | Index-only store: no commits, refs or reflog. A debounced `git prune --expire=now` runs after mutations. Protected secret patterns are always excluded. Ancestor `.gitignore` files and `.git/info/exclude` are honoured. The store is outside the project. A **Delete Stored Baselines (All Workspaces)** command was added. | `hunkwiseGit.ts`, `stateManager.ts`, `ignoreRules.ts`, `fileWatcher.ts`, `extension.ts`, `media/panel.js` | prune removes superseded/removed secrets; `ignoreRules.test.ts` |
| **M-2** Inherits the user's global git config | `process.env` was passed through, so global `commit.gpgSign`, `core.hooksPath` and similar applied. | Minimal environment: `PATH`, temp vars, `HOME=<storage>`, `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_ATTR_NOSYSTEM=1`, `GIT_LITERAL_PATHSPECS=1`. No commits, so signing never triggers. Requires git ≥ 2.32. | `hunkwiseGit.ts` | global config, `GIT_DIR` and `GIT_INDEX_FILE` in the parent env have no effect |
| **M-3** Bulk Discard permanently deletes "new" files | One click unlinked every file classified as new. A store read failure classified every file as new. | Accept All and Discard All need modal confirmation, and each covers only the files listed when you confirmed. New files go to the Trash (`workspace.fs.delete(…, {useTrash:true})`). An unreadable store is reported and files are no longer marked new. | `reviewPanel.ts`, `commands.ts`, `stateManager.ts` | corrupt index makes `listTrackedFiles` throw |
| **M-4** Review is not a security boundary | Baselines were writable by the agent being reviewed. Deleting the store disabled hunkwise silently. A branch switch adopted unreviewed edits. | Store outside the workspace. Deleting the store shows a warning that names the pending count. Automatic branch-switch re-baselining keeps files that are under review (the explicit `clearHunks` command still accepts everything). A tracked file that turns into a symlink, binary or >5 MB file triggers a warning instead of passing silently. | `extension.ts`, `stateManager.ts`, `fileWatcher.ts` | integration `branchSwitch.test.ts` (updated) |
| **M-5** Script injection in the inset webview | The file path and hunk id were embedded with `JSON.stringify` in an inline script under `script-src 'unsafe-inline'`. | The action-bar HTML contains no workspace data, and its script runs under a per-render nonce. Each inset is bound to its file and hunk on the host side; messages carry only `accept`/`discard`. The deleted-lines inset runs no script. `localResourceRoots: []`. Review-panel messages are type-checked and limited to tracked files. | `insetHtml.ts`, `decorationManager.ts`, `reviewPanel.ts` | `insetHtml.test.ts` |
| **L-1** Positional hunk ids | Accept/discard could act on content that changed after it was displayed. | Ids include a SHA-256 prefix of the hunk content. A stale id does nothing and tells you to review again. | `diffEngine.ts`, `commands.ts` | `diffEngine.test.ts` |
| **L-2** Unsaved buffers | Discard saved unrelated unsaved edits; accept stored a dirty buffer. | Accept and discard refuse while the file has unsaved changes. Results of `applyEdit` and `save()` are checked. | `commands.ts` | — |
| **L-3** Binary files decoded as UTF-8 | Binary files were stored lossily and restored corrupted. | Binary (NUL byte), >5 MB, symlinked and unreadable files are never tracked, consistently in every code path. The store itself refuses binary or oversized content as a backstop. Accept refuses a file that is no longer a regular text file under 5 MB (reading a FIFO would block the extension host). | `trackable.ts`, `stateManager.ts`, `fileWatcher.ts`, `hunkwiseGit.ts`, `commands.ts` | `trackable.test.ts`; store content limits |
| **L-4** Worktrees, multi-root | `.git` files (worktrees, submodules) were ignored for HEAD. Paths outside the first folder were recorded with `../`. | `.git` files are resolved for HEAD and `info/exclude`. Paths outside the first workspace folder are ignored, and the store refuses them. | `ignoreRules.ts`, `extension.ts`, `fileWatcher.ts`, `hunkwiseGit.ts` | worktree resolution; outside-workspace refusal |
| **L-5** Swallowed errors, stale `index.lock` | Batch errors were swallowed; a crash left the store locked for good. | Errors surface in a throttled error message. An `index.lock` older than 30 s is removed and the write retried once. | `hunkwiseGit.ts`, `stateManager.ts` | stale vs fresh lock |
| **L-6** Symlinks | Event handlers followed symlinks, so accept could store a link target such as a key. | Symlinks are not tracked. The store refuses symlinks and paths that resolve outside the workspace. Accept refuses symlinked files. Restore never writes through a symlink or outside the workspace. Discard (file or hunk) refuses a file that is now a symlink or resolves outside the workspace: saving writes through the link, so a pending file swapped for a link to e.g. `~/.zshrc` would otherwise receive the baseline. New files are moved to the Trash only from inside the workspace. | `trackable.ts`, `hunkwiseGit.ts`, `commands.ts` | symlink tests |
| **L-7** Risky install procedure | Unpinned clone, `npm install` with scripts, unpinned `npx vsce`, installs into every VS Code build, edits `argv.json`. | Pinned commit, `npm ci --ignore-scripts`, pinned vsce 4.1.1, disposable build environment, a dedicated profile, and a launch flag instead of `argv.json`. | `skills/install-hunkwise/SKILL.md`, `Makefile` | — |
| **I-4** API exported to all extensions | `activate()` returned the state manager (every baseline). | Returned only when `extensionMode === Test`. | `extension.ts` | — |
| **I-6** Leftovers | `.gitignore` lines and `.vscode/hunkwise/` in every project. | The project is never modified. The purge command clears storage. | `commands.ts` | integration `lifecycle.test.ts` |
| Manifest | No Workspace Trust declaration. | `capabilities.untrustedWorkspaces.supported: false`, `virtualWorkspaces: false`. | `package.json` | — |

Bugs found while writing tests and fixed in passing:
- `git show :0:foo` read the baseline of `foo` for a file named `0:foo`. Reads now use an explicit `:0:` stage.
- Rename used glob pathspecs, so renaming `[ab].txt` also moved `a.txt`. `GIT_LITERAL_PATHSPECS=1` fixes this.
- Names containing newlines or tabs were not found again after `ls-tree` quoting. Listing now uses `ls-files -z`.

Found in the final review of this fork and fixed:
- Discard All discarded every pending file, including ones that arrived while the confirmation was open. It now acts on the confirmed list only.
- Discard wrote through a symlink that replaced a pending file (see L-6).
- Accept read any file type (see L-3).
- `hash-object` now passes `--no-filters` explicitly.

## Behaviour changes you will notice

- Baselines and settings are stored in `…/User/workspaceStorage/<id>/molon.hunkwise/`, not in the project. Settings from an upstream `.vscode/hunkwise/settings.json` are not migrated.
- hunkwise no longer edits `.gitignore`.
- hunkwise is off in Restricted Mode.
- Secret-like files (see `PROTECTED_IGNORE_PATTERNS`) are never reviewed by hunkwise, and neither are binary files, files over 5 MB or symlinks. Review those with your own version control.
- Accept All and Discard All ask first. Discarded new files go to the Trash.
- Requires git ≥ 2.32 (for `GIT_CONFIG_GLOBAL`).

## Residual risks (not fixed)

- **hunkwise is still not a security boundary.** An agent running as your user can write to VS Code's extension storage, edit the files hunkwise reads, or race the buffer-equals-disk check. That check treats a write as your own save when the open buffer already matches disk (`fileWatcher.ts`, `onDiskChange`). Edits made through the VS Code API by in-IDE agents count as manual edits by design.
- **Baselines are plaintext** in extension storage. They are not encrypted, and VS Code backups or sync tools may copy them. The protected patterns are a heuristic list, not a guarantee.
- **Once you trust a workspace**, hunkwise snapshots every non-ignored text file in it.
- `.git/info/exclude` and ancestor `.gitignore` files are re-read only when a workspace `.gitignore` changes or the window reloads.
- Only the first folder of a multi-root workspace is tracked.
- At startup, hunkwise still runs a read-only `git config --global core.excludesfile`, to honour your global excludes. It runs from the temp folder with repository variables removed, so no project's git config is consulted.
- Dev-dependency advisories (`npm audit`) are unchanged. They affect the build and test toolchain, not the shipped extension. vsce is pinned by version but not by lockfile.
