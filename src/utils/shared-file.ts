/**
 * Safe updates for JSON files that several processes share
 *
 * Every MCP client starts its own Titan process, and all of them use the same data
 * directory. A layer that writes its in-memory copy over the file deletes whatever another
 * process stored since that copy was read. So each update must take the lock, re-read the
 * file if it changed, and replace it in one step.
 */

import * as fs from 'fs';
import * as path from 'path';
import Database from 'better-sqlite3';

const LOCK_TIMEOUT_MS = 10_000;

/**
 * Run `update` while holding an exclusive lock on `dir`, across processes.
 *
 * The lock is a SQLite write transaction on an otherwise empty database, so the operating
 * system releases it when a process dies. `update` must be synchronous: it must not yield
 * to other work in this process while it holds the lock. Throws if the lock stays busy.
 */
export function withDirectoryLock<T>(dir: string, update: () => T): T {
  fs.mkdirSync(dir, { recursive: true });
  const db = new Database(path.join(dir, '.write-lock.sqlite'), { timeout: LOCK_TIMEOUT_MS });
  try {
    return db.transaction(update).immediate();
  } finally {
    db.close();
  }
}

/**
 * Identify the version of a file, or null if there is no file. A replaced file gets a new
 * inode, so a change is seen even within one clock tick.
 */
export function fileVersion(filePath: string): string | null {
  const stat = fs.statSync(filePath, { throwIfNoEntry: false });
  return stat ? `${stat.ino}:${stat.mtimeMs}:${stat.size}` : null;
}

/**
 * Replace a file in one step: a reader sees the old or the new content, never a part.
 * Follows a symlink and keeps the permissions of the file it replaces.
 */
export function replaceFile(filePath: string, content: string): void {
  const existing = fs.statSync(filePath, { throwIfNoEntry: false });
  const target = existing ? fs.realpathSync(filePath) : filePath;
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { flush: true });
    if (existing) fs.chmodSync(tmp, existing.mode);
    fs.renameSync(tmp, target);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

/**
 * Read a JSON file that is about to be rewritten. Returns null if there is no file.
 *
 * Content that is not JSON is copied aside first, because the rewrite would destroy the
 * only copy. Any other read error is thrown: it does not mean that the file is empty.
 */
export function readJsonForUpdate<T>(filePath: string): T | null {
  if (!fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, 'utf-8');
  try {
    return JSON.parse(raw) as T;
  } catch {
    const backup = `${filePath}.corrupt-${Date.now()}`;
    fs.copyFileSync(filePath, backup, fs.constants.COPYFILE_EXCL);
    console.warn(`${filePath} is not valid JSON. Kept a copy at ${backup}`);
    return null;
  }
}
