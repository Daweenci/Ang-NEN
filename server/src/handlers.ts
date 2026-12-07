import crypto from 'node:crypto';
import { lobbies, activePlayers, pendingInvites, typingTimers, removePendingInvite } from './state.ts';
import { MessageType } from './messageTypes.ts';
import {
  sendResponse,
  sendErrorToPlayer,
  toLobbyDTO,
  isLobbyFull,
  deleteLobby,
  clearLobbyTyping,
  removePlayerFromLobbies,
} from './util.ts';
import {
  broadcastLobbyUpdate,
  broadcastLobbies,
  broadcastTyping,
  broadcastLobbyChatMessage,
} from './broadcasting.ts';
// Database calls run in the database worker and return Promises (database.ts).
// Handlers that use them are async; websocket.ts still runs the messages of one
// connection strictly one after another.
import {
  getPlayerIdByName,
  getPlayerByID,
  areFriends,
  createFriendRequest,
  getPendingFriendRequests,
  handleFriendRequest,
  getFriendsList,
  removeFriend,
  createPrivateMessage,
  getPrivateMessages,
} from './database.ts';
import type {
  FriendWithStatus,
  IncomingMessagePayload,
  Lobby,
  LobbyChatMessage,
  Player,
} from './types.ts';

const MAX_LOBBY_NAME_LENGTH = 64;
const MAX_LOBBY_MESSAGE_LENGTH = 2000;

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

// ---------- Lobbies ----------

export function joinLobbyHandler(player: Player, msg: IncomingMessagePayload): void {
  const lobbyID = asString(msg.lobbyID);
  const lobby = lobbies.get(lobbyID);
  if (!lobby) {
    removePendingInvite(player.id, lobbyID);
    sendResponse(player, { type: MessageType.ResponseJoinLobbyFailed, message: 'Lobby not found' });
    return;
  }

  if (lobby.players.some((p) => p.id === player.id)) {
    return;
  }

  // Only check password if no valid invite (must run before leaving any previous lobby)
  const hasInvite = (pendingInvites.get(player.id) ?? []).includes(lobby.id);
  if (!hasInvite && lobby.password !== asString(msg.password)) {
    sendResponse(player, { type: MessageType.ResponseJoinLobbyFailed, message: 'Incorrect password' });
    return;
  }

  if (isLobbyFull(lobby)) {
    sendResponse(player, { type: MessageType.ResponseJoinLobbyFailed, message: 'Lobby is full' });
    return;
  }

  // Leave current lobby if in one (without broadcasting lobby_list twice)
  for (const other of [...lobbies.values()]) {
    if (other.id === lobby.id) continue;
    const index = other.players.findIndex((p) => p.id === player.id);
    if (index === -1) continue;

    clearLobbyTyping(player.id, other);
    other.players.splice(index, 1);
    other.gameStart = other.gameStart.filter((s) => s.playerID !== player.id);
    if (other.players.length === 0) {
      deleteLobby(other);
    } else {
      broadcastLobbyUpdate(other);
    }
    break;
  }

  lobby.players.push(player);

  // Always clean up any pending invite for this lobby
  removePendingInvite(player.id, lobby.id);

  sendResponse(player, {
    type: MessageType.ResponseJoinLobbySuccessful,
    lobby: toLobbyDTO(lobby),
    chatHistory: lobby.chatHistory,
  });
  broadcastLobbyUpdate(lobby);
  broadcastLobbies();
}

export function leaveLobbyHandler(player: Player, msg: IncomingMessagePayload): void {
  const lobby = lobbies.get(asString(msg.lobbyID));
  if (!lobby) {
    console.log('leaveLobbyHandler: Lobby not found');
    return;
  }

  if (!lobby.players.some((p) => p.id === player.id)) {
    sendErrorToPlayer(player, 'You are not in this lobby');
    return;
  }

  clearLobbyTyping(player.id, lobby);
  lobby.gameStart = lobby.gameStart.filter((s) => s.playerID !== player.id);
  lobby.players = lobby.players.filter((p) => p.id !== player.id);

  if (lobby.players.length === 0) {
    deleteLobby(lobby);
  } else {
    broadcastLobbyUpdate(lobby);
  }

  sendResponse(player, { type: MessageType.ResponseLobbyLeft });
  broadcastLobbies();
}

export function createLobbyHandler(player: Player, msg: IncomingMessagePayload): void {
  const name = asString(msg.lobbyName).trim();
  if (!name || name.length > MAX_LOBBY_NAME_LENGTH) {
    sendErrorToPlayer(player, 'Invalid lobby name');
    return;
  }

  const maxPlayers = Number(msg.maxPlayers);
  if (!Number.isInteger(maxPlayers) || maxPlayers < 2 || maxPlayers > 4) {
    sendErrorToPlayer(player, 'Invalid max players');
    return;
  }

  const isPrivate = Boolean(msg.isPrivate);
  const password = isPrivate ? asString(msg.password).trim() : '';
  if (isPrivate && !password) {
    sendErrorToPlayer(player, 'Private lobby requires a password');
    return;
  }

  // Ensure a player is never in two lobbies simultaneously
  removePlayerFromLobbies(player.id);

  const lobby: Lobby = {
    id: crypto.randomUUID(),
    name,
    maxPlayers,
    isPrivate,
    password,
    players: [player],
    gameStart: [],
    chatHistory: [],
  };
  lobbies.set(lobby.id, lobby);

  sendResponse(player, { type: MessageType.ResponseLobbyCreated, lobby: toLobbyDTO(lobby) });
  broadcastLobbies();
}

export function startGameHandler(player: Player, msg: IncomingMessagePayload): void {
  const lobby = lobbies.get(asString(msg.lobbyID));
  if (!lobby) {
    console.log('startGameHandler: Lobby not found');
    return;
  }
  if (!lobby.players.some((p) => p.id === player.id)) {
    sendErrorToPlayer(player, 'You are not in this lobby');
    return;
  }

  if (!lobby.gameStart.some((s) => s.playerID === player.id)) {
    lobby.gameStart.push({ playerID: player.id });
  }
  broadcastLobbyUpdate(lobby);
}

export function cancelGameHandler(player: Player, msg: IncomingMessagePayload): void {
  const lobby = lobbies.get(asString(msg.lobbyID));
  if (!lobby) {
    console.log('cancelGameHandler: Lobby not found');
    return;
  }
  if (!lobby.players.some((p) => p.id === player.id)) {
    sendErrorToPlayer(player, 'You are not in this lobby');
    return;
  }

  lobby.gameStart = lobby.gameStart.filter((s) => s.playerID !== player.id);
  broadcastLobbyUpdate(lobby);
}

// ---------- Friends ----------

function sendFriendRequestResult(player: Player, success: boolean, message: string): void {
  sendResponse(player, { type: MessageType.ResponseFriendRequestSent, success, message });
}

export async function sendFriendRequestHandler(player: Player, msg: IncomingMessagePayload): Promise<void> {
  const friendID = await getPlayerIdByName(asString(msg.friendName));
  if (!friendID) {
    sendFriendRequestResult(player, false, 'Player not found');
    return;
  }

  if (player.id === friendID) {
    sendFriendRequestResult(player, false, 'You cannot add yourself');
    return;
  }

  if (await areFriends(player.id, friendID)) {
    sendFriendRequestResult(player, false, 'You are already friends');
    return;
  }

  try {
    await createFriendRequest(player.id, friendID);
  } catch (err) {
    if (err instanceof Error && err.name === 'FriendRequestExistsError') {
      sendFriendRequestResult(player, false, 'Friend request already sent');
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    console.log(`sendFriendRequestHandler: ${message}`);
    sendFriendRequestResult(player, false, 'Error creating friend request');
    return;
  }

  sendFriendRequestResult(player, true, 'Friend request sent');

  // Live notification for the receiver, if online
  const friend = activePlayers.get(friendID);
  if (!friend) {
    console.log('sendFriendRequestHandler: Friend not online');
    return;
  }
  sendResponse(friend, {
    type: MessageType.ResponseFriendRequestReceived,
    player: { id: player.id, name: player.name },
  });
}

export async function acceptFriendRequestHandler(
  player: Player,
  msg: IncomingMessagePayload
): Promise<void> {
  const friendID = asString(msg.friendID);
  const acceptRequest = Boolean(msg.acceptRequest);

  try {
    await handleFriendRequest(friendID, player.id, acceptRequest);
  } catch (err) {
    sendErrorToPlayer(player, 'Error handling friend request');
    const message = err instanceof Error ? err.message : String(err);
    console.log(`acceptFriendRequestHandler: ${message}`);
    return;
  }

  sendResponse(player, {
    type: MessageType.ResponsePendingFriendRequests,
    pendingFriendRequests: await getPendingFriendRequests(player.id),
  });
  if (acceptRequest) {
    sendResponse(player, {
      type: MessageType.ResponseFriendsList,
      friendsList: await getFriendsWithOnlineStatus(player.id),
    });
  }

  const friend = activePlayers.get(friendID);
  if (!friend) {
    console.log('acceptFriendRequestHandler: Friend not online');
    return;
  }
  sendResponse(friend, {
    type: MessageType.ResponsePendingFriendRequests,
    pendingFriendRequests: await getPendingFriendRequests(friendID),
  });

  if (acceptRequest) {
    sendResponse(friend, {
      type: MessageType.ResponseFriendRequestAccepted,
      friend: { id: player.id, name: player.name, isOnline: true },
    });
  }
}

export async function removeFriendHandler(player: Player, msg: IncomingMessagePayload): Promise<void> {
  const friendID = asString(msg.friendID);
  try {
    await removeFriend(player.id, friendID);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.log(`removeFriendHandler: ${message}`);
    sendErrorToPlayer(player, 'Error removing friend');
    return;
  }

  sendResponse(player, { type: MessageType.ResponseFriendRemoved, friendID });

  const friend = activePlayers.get(friendID);
  if (friend) {
    sendResponse(friend, {
      type: MessageType.ResponseFriendsList,
      friendsList: await getFriendsWithOnlineStatus(friendID),
    });
  }
}

export async function getFriendsWithOnlineStatus(playerID: string): Promise<FriendWithStatus[]> {
  return (await getFriendsList(playerID)).map((f) => ({
    id: f.id,
    name: f.name,
    isOnline: activePlayers.has(f.id),
  }));
}

export async function pingAllFriendsOnlineStatusHandler(
  playerID: string,
  isOnline: boolean
): Promise<void> {
  const dbPlayer = await getPlayerByID(playerID);
  if (!dbPlayer) {
    console.log('pingAllFriendsOnlineStatusHandler: Player not found');
    return;
  }

  const response = {
    type: MessageType.ResponseFriendOnlineStatus,
    friend: { id: dbPlayer.id, name: dbPlayer.username, isOnline },
  };
  for (const f of await getFriendsList(playerID)) {
    sendResponse(activePlayers.get(f.id), response);
  }
}

// ---------- Private chat ----------

const MAX_PRIVATE_MESSAGE_LENGTH = 2000;

export async function sendPrivateMessageHandler(
  player: Player,
  msg: IncomingMessagePayload
): Promise<void> {
  const friendID = asString(msg.friendID);
  const content = typeof msg.content === 'string' ? msg.content.trim() : '';
  if (!content || content.length > MAX_PRIVATE_MESSAGE_LENGTH) {
    sendErrorToPlayer(player, 'Invalid message');
    return;
  }
  if (!(await areFriends(player.id, friendID))) {
    sendErrorToPlayer(player, 'You can only message friends');
    return;
  }

  const message = await createPrivateMessage(player.id, friendID, content);
  stopPrivateTyping(player.id, friendID);

  // Echo to the sender (confirms the stored message) and push live to the friend.
  // friendID is always "the other person" from the receiver's point of view.
  sendResponse(player, { type: MessageType.ResponsePrivateMessage, friendID, message });
  sendResponse(activePlayers.get(friendID), {
    type: MessageType.ResponsePrivateMessage,
    friendID: player.id,
    message,
  });
}

export async function getPrivateMessagesHandler(
  player: Player,
  msg: IncomingMessagePayload
): Promise<void> {
  const friendID = asString(msg.friendID);
  if (!(await areFriends(player.id, friendID))) {
    sendErrorToPlayer(player, 'You can only message friends');
    return;
  }
  sendResponse(player, {
    type: MessageType.ResponsePrivateMessages,
    friendID,
    messages: await getPrivateMessages(player.id, friendID),
  });
}

const privateTypingTimers = new Map<string, ReturnType<typeof setTimeout>>(); // "playerID:friendID" -> timeout

export async function privateTypingHandler(
  player: Player,
  msg: IncomingMessagePayload
): Promise<void> {
  const friendID = asString(msg.friendID);
  if (!msg.isTyping) {
    stopPrivateTyping(player.id, friendID);
    return;
  }
  if (!(await areFriends(player.id, friendID))) return;

  sendResponse(activePlayers.get(friendID), {
    type: MessageType.ResponsePrivateTyping,
    friendID: player.id,
    isTyping: true,
  });

  const key = `${player.id}:${friendID}`;
  clearTimeout(privateTypingTimers.get(key));
  privateTypingTimers.set(
    key,
    setTimeout(() => stopPrivateTyping(player.id, friendID), 5000)
  );
}

function stopPrivateTyping(playerID: string, friendID: string): void {
  const key = `${playerID}:${friendID}`;
  if (!privateTypingTimers.has(key)) return;
  clearTimeout(privateTypingTimers.get(key));
  privateTypingTimers.delete(key);

  sendResponse(activePlayers.get(friendID), {
    type: MessageType.ResponsePrivateTyping,
    friendID: playerID,
    isTyping: false,
  });
}

// ---------- Lobby chat & typing ----------

export function sendLobbyChatMessageHandler(player: Player, msg: IncomingMessagePayload): void {
  const lobby = lobbies.get(asString(msg.lobbyID));
  if (!lobby) {
    console.log('sendLobbyChatMessageHandler: Lobby not found');
    return;
  }

  if (!lobby.players.some((p) => p.id === player.id)) {
    sendErrorToPlayer(player, 'You are not in this lobby');
    return;
  }

  const content = asString(msg.content).trim();
  if (!content || content.length > MAX_LOBBY_MESSAGE_LENGTH) {
    sendErrorToPlayer(player, 'Invalid message');
    return;
  }

  const chatMsg: LobbyChatMessage = {
    senderID: player.id,
    senderName: player.name,
    content,
  };
  lobby.chatHistory.push(chatMsg);

  // Broadcast to all players in lobby
  broadcastLobbyChatMessage(lobby, chatMsg);

  clearLobbyTyping(player.id, lobby);
}

export function typingHandler(player: Player, msg: IncomingMessagePayload): void {
  const lobby = lobbies.get(asString(msg.lobbyID));
  if (!lobby || !lobby.players.some((p) => p.id === player.id)) return;

  if (!msg.isTyping) {
    clearLobbyTyping(player.id, lobby);
    return;
  }

  broadcastTyping(lobby, player.id, player.name, true);

  clearTimeout(typingTimers.get(player.id)?.timer);
  // Fallback if the frontend does not send an explicit stop signal
  typingTimers.set(player.id, {
    timer: setTimeout(() => clearLobbyTyping(player.id, lobby), 5000),
    lobbyID: lobby.id,
    playerName: player.name,
  });
}

// ---------- Invites ----------

function sendInviteResult(player: Player, success: boolean, message: string): void {
  sendResponse(player, { type: MessageType.ResponseInviteSent, success, message });
}

export async function inviteToLobbyHandler(
  player: Player,
  msg: IncomingMessagePayload
): Promise<void> {
  const lobby = lobbies.get(asString(msg.lobbyID));
  if (!lobby) {
    console.log('inviteToLobbyHandler: Lobby not found');
    return;
  }

  if (!lobby.players.some((p) => p.id === player.id)) {
    sendInviteResult(player, false, 'You are not in this lobby');
    return;
  }

  const friendID = asString(msg.friendID);
  if (!friendID || friendID === player.id) {
    sendInviteResult(player, false, 'You cannot invite yourself');
    return;
  }

  if (!(await areFriends(player.id, friendID))) {
    sendInviteResult(player, false, 'You can only invite friends');
    return;
  }

  // Re-check mutable in-memory state after awaiting the database worker
  const currentLobby = lobbies.get(lobby.id);
  if (!currentLobby || !currentLobby.players.some((p) => p.id === player.id)) {
    sendInviteResult(player, false, 'You are not in this lobby');
    return;
  }

  if (isLobbyFull(currentLobby)) {
    sendInviteResult(player, false, 'Lobby is full');
    return;
  }

  const friend = activePlayers.get(friendID);
  if (!friend) {
    sendInviteResult(player, false, 'Player is not online');
    return;
  }

  if (currentLobby.players.some((p) => p.id === friendID)) {
    sendInviteResult(player, false, 'Player is already in this lobby');
    return;
  }

  const invites = pendingInvites.get(friendID) ?? [];
  if (invites.includes(currentLobby.id)) {
    sendInviteResult(player, false, 'Invite already sent');
    return;
  }

  pendingInvites.set(friendID, [...invites, currentLobby.id]);

  sendInviteResult(player, true, 'Invite sent');

  // Live notification for the invitee
  sendResponse(friend, {
    type: MessageType.ResponseInviteReceived,
    lobbyID: currentLobby.id,
    lobbyName: currentLobby.name,
    inviterID: player.id,
    inviterName: player.name,
  });
}

export function declineInviteHandler(player: Player, msg: IncomingMessagePayload): void {
  const lobbyID = asString(msg.lobbyID);
  removePendingInvite(player.id, lobbyID);
  sendResponse(player, { type: MessageType.ResponseInviteDeclined, lobbyID });
}
