---
name: install-hunkwise
description: Build and install the hardened hunkwise fork from a pinned commit. Only run this when the user explicitly asks and has reviewed the steps; never run it unattended.
disable-model-invocation: true
---

# Install hunkwise (hardened fork)

hunkwise uses a proposed VS Code API (`editorInsets`), so it cannot come from the Marketplace. You
build a `.vsix` yourself. Every step that executes repository or npm code runs in a **disposable
build environment**: a VM or container with no credentials, no SSH agent, no mounted home
directory and network access only to the npm registry. The developer machine only receives the
finished `.vsix` and its checksum.

What changed versus upstream, and why, is in `SECURITY-HARDENING.md`.

## Prerequisites

- Build environment: Node.js ≥ 18, npm, git ≥ 2.32.
- Developer machine: VS Code ≥ 1.90 with the `code` CLI, and git ≥ 2.32.

## 1. Fetch a pinned commit (build environment)

Use the exact commit you reviewed. Do not use a branch name.

```bash
COMMIT=<reviewed commit SHA>
git clone --no-checkout <your fork URL> hunkwise && cd hunkwise
git -c core.hooksPath=/dev/null checkout --detach "$COMMIT"
git rev-parse HEAD   # must print $COMMIT
```

## 2. Install dependencies without lifecycle scripts (build environment)

```bash
npm ci --ignore-scripts
npm audit --omit=dev   # runtime tree: expect diff + ignore, no advisories
npm test               # unit tests, including the hardening regressions
```

## 3. Package with a pinned vsce (build environment)

```bash
npm_config_ignore_scripts=true npx --yes @vscode/vsce@4.1.1 package --allow-missing-repository
shasum -a 256 hunkwise-*.vsix
```

Do not use `--no-dependencies`: the runtime dependencies (`diff`, `ignore`) must be bundled.
Before copying the `.vsix` out, list its contents (`unzip -l hunkwise-*.vsix`). Expect `out/`,
`media/`, `node_modules/diff`, `node_modules/ignore` and the manifest, and nothing else.

## Linux: VS Code stable compatibility

On some Linux distributions (e.g. CachyOS), the proposed `editorInsets` API may not work in VS Code **stable**. If the target is Linux with only VS Code stable installed, warn the user before installing:

> ⚠️ hunkwise may not work on VS Code stable on some Linux distributions. If it fails to activate, switch to [VS Code Insiders](https://code.visualstudio.com/insiders/). See [issue #20](https://github.com/molon/hunkwise/issues/20) for details.

Continue with the installation, but surface this warning first.

## 4. Install into a dedicated profile (developer machine)

Copy the `.vsix` across and check the checksum against step 3. Then install it into its own
profile, so your main profile and its other extensions are unaffected:

```bash
shasum -a 256 hunkwise-*.vsix
code --profile hunkwise --install-extension hunkwise-<version>.vsix
```

## 5. Enable the proposed API for that launch only

Prefer a launch flag to editing `argv.json`. The flag applies only to the window you start:

```bash
code --profile hunkwise --enable-proposed-api molon.hunkwise /path/to/project
```

The extension runs only in trusted workspaces. It is disabled in Restricted Mode.

## Uninstall and clean up

1. In the hunkwise profile, run **hunkwise: Delete Stored Baselines (All Workspaces)**.
2. Uninstall the extension: `code --profile hunkwise --uninstall-extension molon.hunkwise`.
3. If you previously used upstream hunkwise ≤ 0.0.29, delete any `.vscode/hunkwise/` directories
   it left in your projects. They contain copies of file contents.

## Notes

- Baselines and settings live in VS Code's per-workspace extension storage
  (`…/User/workspaceStorage/<id>/molon.hunkwise/`), not in the project.
- If the extension fails to activate, check the extension host log under
  `~/Library/Application Support/Code/logs/<timestamp>/window1/exthost/` (macOS).
