import { getDB } from './db.ts';
import type { FriendEntry, PendingFriendRequest, PrivateMessageDTO } from './types.ts';

interface MessageRow {
  id: number;
  sender_id: string;
  content: string;
  created_at: string;
}

// Runs inside the database worker. Errors cross the thread boundary by name,
// so callers check err.name === 'FriendRequestExistsError'.
export class FriendRequestExistsError extends Error {
  constructor() {
    super('friend request already exists');
    this.name = 'FriendRequestExistsError';
  }
}

// friend_lists stores every pair once, with the smaller ID first
function orderedPair(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

export function createFriendRequest(playerID: string, friendID: string): void {
  try {
    getDB()
      .prepare('INSERT INTO friend_requests (sender_id, receiver_id) VALUES (?, ?)')
      .run(playerID, friendID);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('UNIQUE constraint failed')) {
      throw new FriendRequestExistsError();
    }
    console.log(`Error creating friend request: ${message}`);
    throw err;
  }
}

export function getPendingFriendRequests(playerID: string): PendingFriendRequest[] {
  try {
    return getDB()
      .prepare(
        `SELECT fr.sender_id AS id, p.username AS name
         FROM friend_requests fr
         JOIN players p ON fr.sender_id = p.id
         WHERE fr.receiver_id = ? AND fr.status = 'pending'`
      )
      .all(playerID) as PendingFriendRequest[];
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.log(`Error fetching friend requests: ${message}`);
    return [];
  }
}

export function handleFriendRequest(senderID: string, receiverID: string, acceptRequest: boolean): void {
  const db = getDB();
  const processRequest = db.transaction(() => {
    const result = db
      .prepare(`DELETE FROM friend_requests WHERE sender_id = ? AND receiver_id = ? AND status = 'pending'`)
      .run(senderID, receiverID);

    if (result.changes === 0) {
      throw new Error('friend request not found');
    }

    if (!acceptRequest) {
      return;
    }

    // If both players sent requests to each other, clear the reverse request too
    db.prepare(`DELETE FROM friend_requests WHERE sender_id = ? AND receiver_id = ? AND status = 'pending'`).run(
      receiverID,
      senderID
    );

    const [firstID, secondID] = orderedPair(senderID, receiverID);
    try {
      db.prepare('INSERT INTO friend_lists (first_player_id, second_player_id) VALUES (?, ?)').run(
        firstID,
        secondID
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes('UNIQUE constraint failed')) {
        return;
      }
      console.log(`Error creating friendship: ${message}`);
      throw err;
    }
  });
  processRequest();
}

export function getFriendsList(playerID: string): FriendEntry[] {
  try {
    return getDB()
      .prepare(
        `SELECT fl.second_player_id AS id, p.username AS name
         FROM friend_lists fl
         JOIN players p ON p.id = fl.second_player_id
         WHERE fl.first_player_id = ?

         UNION

         SELECT fl.first_player_id AS id, p.username AS name
         FROM friend_lists fl
         JOIN players p ON p.id = fl.first_player_id
         WHERE fl.second_player_id = ?`
      )
      .all(playerID, playerID) as FriendEntry[];
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.log(`Error fetching friends list: ${message}`);
    return [];
  }
}

export function areFriends(playerID: string, otherPlayerID: string): boolean {
  const [firstID, secondID] = orderedPair(playerID, otherPlayerID);
  const row = getDB()
    .prepare('SELECT 1 FROM friend_lists WHERE first_player_id = ? AND second_player_id = ?')
    .get(firstID, secondID);
  return Boolean(row);
}

export function removeFriend(playerID: string, friendID: string): void {
  const db = getDB();
  const [firstID, secondID] = orderedPair(playerID, friendID);

  // messages references friend_lists, so the chat has to go first
  const remove = db.transaction(() => {
    db.prepare('DELETE FROM messages WHERE first_player_id = ? AND second_player_id = ?').run(firstID, secondID);
    return db
      .prepare('DELETE FROM friend_lists WHERE first_player_id = ? AND second_player_id = ?')
      .run(firstID, secondID);
  });

  if (remove().changes === 0) {
    throw new Error('friendship not found');
  }
}

// ---------- Private messages ----------

// SQLite CURRENT_TIMESTAMP is "YYYY-MM-DD HH:MM:SS" in UTC
function toPrivateMessageDTO(row: MessageRow): PrivateMessageDTO {
  return {
    id: row.id,
    senderID: row.sender_id,
    content: row.content,
    timestamp: Date.parse(row.created_at.replace(' ', 'T') + 'Z'),
  };
}

export function createPrivateMessage(senderID: string, friendID: string, content: string): PrivateMessageDTO {
  const [firstID, secondID] = orderedPair(senderID, friendID);
  const row = getDB()
    .prepare(
      `INSERT INTO messages (first_player_id, second_player_id, sender_id, content)
       VALUES (?, ?, ?, ?)
       RETURNING id, sender_id, content, created_at`
    )
    .get(firstID, secondID, senderID, content) as MessageRow;
  return toPrivateMessageDTO(row);
}

// Most recent messages of a chat, oldest first
export function getPrivateMessages(playerID: string, friendID: string, limit = 200): PrivateMessageDTO[] {
  const [firstID, secondID] = orderedPair(playerID, friendID);
  const rows = getDB()
    .prepare(
      `SELECT * FROM (
         SELECT id, sender_id, content, created_at
         FROM messages
         WHERE first_player_id = ? AND second_player_id = ?
         ORDER BY id DESC
         LIMIT ?
       ) ORDER BY id ASC`
    )
    .all(firstID, secondID, limit) as MessageRow[];
  return rows.map(toPrivateMessageDTO);
}
