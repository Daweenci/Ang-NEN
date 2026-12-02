import { WorkerPool } from './workers/workerPool.ts';
import type {
  DbPlayer,
  FriendEntry,
  LoginData,
  PendingFriendRequest,
  PrivateMessageDTO,
  RefreshRotationResult,
} from './types.ts';

// Asynchronous access to the database. Every call is executed in the database
// worker (workers/dbWorker) and returns a Promise.
let pool: WorkerPool | null = null;
const workerExt = import.meta.url.endsWith('.ts') ? '.ts' : '.js';

export async function initDatabase(): Promise<void> {
  pool = new WorkerPool(new URL(`./workers/dbWorker${workerExt}`, import.meta.url), 1);
  await pool.call<boolean>('ping'); // resolves once the schema is loaded
}

export async function closeDatabase(): Promise<void> {
  if (!pool) return;
  await pool.call<void>('closeDB');
  await pool.close();
  pool = null;
}

function getPool(): WorkerPool {
  if (!pool) {
    throw new Error('Database worker pool is not initialized');
  }
  return pool;
}

// players
export const createPlayer = (username: string, passwordHash: string): Promise<string> =>
  getPool().call<string>('createPlayer', username, passwordHash);

export const getLoginData = (username: string): Promise<LoginData | null> =>
  getPool().call<LoginData | null>('getLoginData', username);

export const updateLastLogin = (playerID: string): Promise<void> =>
  getPool().call<void>('updateLastLogin', playerID);

export const getPlayerByID = (playerID: string): Promise<DbPlayer | null> =>
  getPool().call<DbPlayer | null>('getPlayerByID', playerID);

export const getPlayerIdByName = (username: string): Promise<string | null> =>
  getPool().call<string | null>('getPlayerIdByName', username);

// friends and private messages
export const areFriends = (playerID: string, otherPlayerID: string): Promise<boolean> =>
  getPool().call<boolean>('areFriends', playerID, otherPlayerID);

export const createFriendRequest = (playerID: string, friendID: string): Promise<void> =>
  getPool().call<void>('createFriendRequest', playerID, friendID);

export const getPendingFriendRequests = (playerID: string): Promise<PendingFriendRequest[]> =>
  getPool().call<PendingFriendRequest[]>('getPendingFriendRequests', playerID);

export const handleFriendRequest = (
  senderID: string,
  receiverID: string,
  acceptRequest: boolean
): Promise<void> => getPool().call<void>('handleFriendRequest', senderID, receiverID, acceptRequest);

export const getFriendsList = (playerID: string): Promise<FriendEntry[]> =>
  getPool().call<FriendEntry[]>('getFriendsList', playerID);

export const removeFriend = (playerID: string, friendID: string): Promise<void> =>
  getPool().call<void>('removeFriend', playerID, friendID);

export const createPrivateMessage = (
  senderID: string,
  friendID: string,
  content: string
): Promise<PrivateMessageDTO> =>
  getPool().call<PrivateMessageDTO>('createPrivateMessage', senderID, friendID, content);

export const getPrivateMessages = (
  playerID: string,
  friendID: string,
  limit = 200
): Promise<PrivateMessageDTO[]> =>
  getPool().call<PrivateMessageDTO[]>('getPrivateMessages', playerID, friendID, limit);

// sessions (refresh tokens)
export const createSession = (playerID: string): Promise<{ familyID: string; token: string }> =>
  getPool().call<{ familyID: string; token: string }>('createSession', playerID);

export const rotateRefreshToken = (token: string): Promise<RefreshRotationResult> =>
  getPool().call<RefreshRotationResult>('rotateRefreshToken', token);

export const revokeSessionByToken = (token: string): Promise<string | null> =>
  getPool().call<string | null>('revokeSessionByToken', token);

export const deleteExpiredRefreshTokens = (): Promise<number> =>
  getPool().call<number>('deleteExpiredRefreshTokens');
