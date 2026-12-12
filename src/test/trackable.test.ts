// Regression tests for audit L-3 (binary files corrupted on restore) and L-6 (symlinks).
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { MAX_TRACKED_BYTES, isTrackableFile, isTrackableText, readTrackable } from '../trackable';

let dir: string;
before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-track-')); });
after(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('trackable', () => {
  it('accepts ordinary text, including non-ASCII', async () => {
    const f = path.join(dir, 'a.sol');
    fs.writeFileSync(f, 'contract Vault { /* ünïcödé */ }\n');
    assert.ok(await isTrackableFile(f));
    assert.equal(await readTrackable(f), 'contract Vault { /* ünïcödé */ }\n');
  });

  it('accepts empty files', async () => {
    const f = path.join(dir, 'empty');
    fs.writeFileSync(f, '');
    assert.equal(await readTrackable(f), '');
  });

  it('rejects binary files', async () => {
    const f = path.join(dir, 'b.bin');
    fs.writeFileSync(f, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0xff]));
    assert.equal(await isTrackableFile(f), false);
    assert.equal(await readTrackable(f), undefined);
    assert.equal(isTrackableText('a\u0000b'), false);
  });

  it('rejects files over the size cap', async () => {
    const f = path.join(dir, 'big.txt');
    const fd = fs.openSync(f, 'w');
    fs.ftruncateSync(fd, MAX_TRACKED_BYTES + 1);
    fs.closeSync(fd);
    assert.equal(await isTrackableFile(f), false);
  });

  it('rejects symlinks, even to text files', { skip: process.platform === 'win32' }, async () => {
    const target = path.join(dir, 'outside-key.txt');
    fs.writeFileSync(target, 'PRIVATE\n');
    const link = path.join(dir, 'link.txt');
    fs.symlinkSync(target, link);
    assert.equal(await isTrackableFile(link), false);
    assert.equal(await readTrackable(link), undefined);
  });

  it('rejects directories and missing files', async () => {
    assert.equal(await isTrackableFile(dir), false);
    assert.equal(await readTrackable(path.join(dir, 'nope')), undefined);
  });
});
