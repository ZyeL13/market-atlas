import { DatabaseSync } from "node:sqlite";
import { chmodSync, existsSync, mkdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * Consistent SQLite backup via VACUUM INTO (v1.4.0). VACUUM INTO writes a
 * transactionally consistent copy of the live database (WAL included)
 * without stopping writers for longer than the copy itself — unlike
 * copying the .db file, which can miss WAL contents or catch a torn page.
 * The copy is integrity-checked before success is reported, and an
 * existing destination is never overwritten.
 */
export interface BackupResult {
  path: string;
  sizeBytes: number;
  integrity: string;
}

export function backupFileName(now: Date): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return `market-atlas-${stamp}.db`;
}

export function backupDatabase(db: DatabaseSync, destDir: string, now: Date = new Date()): BackupResult {
  const dir = resolve(destDir);
  mkdirSync(dir, { recursive: true });
  const dest = join(dir, backupFileName(now));
  if (existsSync(dest)) {
    throw new Error(`backup destination already exists, refusing to overwrite: ${dest}`);
  }
  // VACUUM INTO takes a string literal; escape single quotes by doubling.
  db.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`);
  const copy = new DatabaseSync(dest, { readOnly: true });
  let integrity: string;
  try {
    const row = copy.prepare("PRAGMA integrity_check").get() as unknown as { integrity_check: string };
    integrity = row.integrity_check;
  } finally {
    copy.close();
  }
  try { chmodSync(dest, 0o600); } catch { /* best effort */ }
  if (integrity !== "ok") {
    throw new Error(`backup written to ${dest} but integrity_check reported: ${integrity}`);
  }
  return { path: dest, sizeBytes: statSync(dest).size, integrity };
}
