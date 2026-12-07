import { getDB } from './db.ts';
import type { DbPlayer, LoginData } from './types.ts';

// Runs inside the database worker. Passwords are hashed in the password worker
// (passwords.ts); this module only stores and returns the hash.

export class UsernameTakenError extends Error {
  constructor() {
    super('username already taken');
    this.name = 'UsernameTakenError';
  }
}

export function createPlayer(username: string, passwordHash: string): string {
  try {
    const row = getDB()
      .prepare('INSERT INTO players (username, password_hash) VALUES (?, ?) RETURNING id')
      .get(username, passwordHash) as { id: string };
    return row.id;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('UNIQUE constraint failed')) {
      throw new UsernameTakenError();
    }
    throw new Error(`failed to create player: ${message}`);
  }
}

// Returns { id, password_hash } for the login check, or null if the name is unknown
export function getLoginData(username: string): LoginData | null {
  return (
    (getDB()
      .prepare('SELECT id, password_hash FROM players WHERE username = ?')
      .get(username) as LoginData | undefined) ?? null
  );
}

export function updateLastLogin(playerID: string): void {
  getDB().prepare('UPDATE players SET last_login = CURRENT_TIMESTAMP WHERE id = ?').run(playerID);
}

export function getPlayerByID(playerID: string): DbPlayer | null {
  return (
    (getDB()
      .prepare('SELECT id, username, created_at, last_login FROM players WHERE id = ?')
      .get(playerID) as DbPlayer | undefined) ?? null
  );
}

export function getPlayerIdByName(username: string): string | null {
  const row = getDB()
    .prepare('SELECT id FROM players WHERE username = ?')
    .get(username) as { id: string } | undefined;
  return row ? row.id : null;
}
