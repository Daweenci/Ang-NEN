import Database from 'better-sqlite3';
import type { Database as SQLiteDatabase } from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Works identically from both server/src/ and server/dist/
const SERVER_ROOT = path.resolve(__dirname, '..');

export let db: SQLiteDatabase | null = null;

export function getDB(): SQLiteDatabase {
  if (!db) {
    throw new Error('Database is not initialized');
  }
  return db;
}

export function initDB(): void {
  const dbPath = process.env.DB_PATH || path.join(SERVER_ROOT, 'game.db');
  db = new Database(dbPath);

  const row = db.prepare('SELECT sqlite_version() AS version').get() as { version: string };
  console.log('SQLite version:', row.version);

  // Recommended SQLite settings for servers
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');

  loadSchema();

  console.log('Database connection established successfully');
}

function loadSchema(): void {
  const schema = fs.readFileSync(path.join(SERVER_ROOT, 'schema.sql'), 'utf8');
  getDB().exec(schema);
}

export function closeDB(): void {
  if (db) {
    db.close();
    db = null;
  }
}
