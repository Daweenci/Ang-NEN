import type { WebSocket } from 'ws';

export interface PlayerDTO {
  id: string;
  name: string;
}

export interface Player extends PlayerDTO {
  sessionID: string;
  ws: WebSocket;
}

export interface DbPlayer {
  id: string;
  username: string;
  created_at: string;
  last_login: string | null;
}

export interface LoginData {
  id: string;
  password_hash: string;
}

export interface FriendEntry {
  id: string;
  name: string;
}

export interface FriendWithStatus extends FriendEntry {
  isOnline: boolean;
}

export interface PendingFriendRequest {
  id: string;
  name: string;
}

export interface PlayerStarted {
  playerID: string;
}

export interface LobbyChatMessage {
  senderID: string;
  senderName: string;
  content: string;
}

export interface Lobby {
  id: string;
  name: string;
  maxPlayers: number;
  isPrivate: boolean;
  password: string;
  players: Player[];
  gameStart: PlayerStarted[];
  chatHistory: LobbyChatMessage[];
}

export interface LobbyDTO {
  id: string;
  name: string;
  maxPlayers: number;
  isPrivate: boolean;
  players: PlayerDTO[];
  gameStart: PlayerStarted[];
}

export interface PrivateMessageDTO {
  id: number;
  senderID: string;
  content: string;
  timestamp: number;
}

export interface SessionClaims {
  playerID: string;
  sessionID: string;
}

export interface AuthenticatedSession {
  dbPlayer: DbPlayer;
  sessionID: string;
}

export type RefreshRotationResult =
  | { status: 'ok'; playerID: string; familyID: string; token: string }
  | { status: 'grace' }
  | { status: 'invalid' };

export interface WorkerRequest<M extends string = string> {
  id: number;
  method: M;
  args: unknown[];
}

export interface WorkerResponse {
  id: number;
  result?: unknown;
  error?: {
    name: string;
    message: string;
  };
}

export interface IncomingMessagePayload {
  type: string;
  [key: string]: unknown;
}

export type MessageHandler = (player: Player, msg: IncomingMessagePayload) => void | Promise<void>;
