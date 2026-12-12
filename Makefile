# Build in a disposable environment (VM/container with no credentials), not on a machine that
# holds keys. See skills/install-hunkwise/SKILL.md.

# Pinned packager. It is not in package-lock.json, so its dependency tree is not
# integrity-pinned. Run it only in the disposable build environment.
VSCE_VERSION ?= 4.1.1
VERSION := $(shell node -p "require('./package.json').version")
VSIX := hunkwise-$(VERSION).vsix
PROFILE ?= hunkwise

.PHONY: deps build test checksum install

deps:
	npm ci --ignore-scripts

build: deps
	npm_config_ignore_scripts=true npx --yes @vscode/vsce@$(VSCE_VERSION) package --allow-missing-repository
	shasum -a 256 $(VSIX)

test: deps
	npm test

checksum:
	shasum -a 256 $(VSIX)

# Installs into a dedicated VS Code profile only. Verify the checksum of the .vsix you copied out
# of the build environment first. Launch with:
#   code --profile $(PROFILE) --enable-proposed-api molon.hunkwise <folder>
install:
	code --profile $(PROFILE) --install-extension $(VSIX)
