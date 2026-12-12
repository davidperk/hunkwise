import * as fs from 'fs';

/**
 * Files larger than this are not tracked. Baselines are held in memory and read back through a
 * child-process pipe, so very large files are both costly and pointless to review hunk by hunk.
 */
export const MAX_TRACKED_BYTES = 5 * 1024 * 1024;

const SNIFF_BYTES = 8000;

/**
 * True if decoded text is something hunkwise can review and restore faithfully: within the size
 * cap and free of NUL characters. Binary content decoded as UTF-8 is lossy, so restoring it would
 * corrupt the file (audit L-3); such files are simply not tracked.
 */
export function isTrackableText(content: string): boolean {
  return content.length <= MAX_TRACKED_BYTES && !content.includes('\u0000');
}

/**
 * Cheap on-disk check: a regular file (not a symlink), within the size cap, with no NUL byte in
 * its first 8 KB. Symlinks are excluded so a link to a file outside the workspace (e.g. a key)
 * can never be copied into the baseline store (audit L-6).
 */
export async function isTrackableFile(filePath: string): Promise<boolean> {
  try {
    const st = await fs.promises.lstat(filePath);
    if (!st.isFile() || st.size > MAX_TRACKED_BYTES) return false;
    const fh = await fs.promises.open(filePath, 'r');
    try {
      const buf = Buffer.alloc(Math.min(SNIFF_BYTES, st.size));
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      return !buf.subarray(0, bytesRead).includes(0);
    } finally {
      await fh.close();
    }
  } catch {
    return false;
  }
}

/** Read a file for tracking; undefined if missing, unreadable, a symlink, binary or too large. */
export async function readTrackable(filePath: string): Promise<string | undefined> {
  if (!(await isTrackableFile(filePath))) return undefined;
  try {
    const content = await fs.promises.readFile(filePath, 'utf-8');
    return isTrackableText(content) ? content : undefined;
  } catch {
    return undefined;
  }
}
