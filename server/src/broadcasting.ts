import { activePlayers } from './state.ts';
import { MessageType } from './messageTypes.ts';
import { sendResponse, toLobbyDTO, getLobbiesList } from './util.ts';
import type { Lobby, LobbyChatMessage } from './types.ts';

export function broadcastToLobbyPlayers(lobby: Lobby, response: Record<string, unknown>): void {
  for (const player of [...lobby.players]) {
    sendResponse(player, response);
  }
}

export function broadcastLobbyUpdate(lobby: Lobby): void {
  broadcastToLobbyPlayers(lobby, {
    type: MessageType.ResponseLobbyUpdated,
    lobby: toLobbyDTO(lobby),
  });
}

// Sends the full lobby list to every connected player (main menu live update)
export function broadcastLobbies(): void {
  const response = {
    type: MessageType.ResponseLobbyList,
    lobbies: getLobbiesList(),
  };
  for (const player of activePlayers.values()) {
    sendResponse(player, response);
  }
}

export function broadcastTyping(
  lobby: Lobby,
  playerID: string,
  playerName: string,
  isTyping: boolean
): void {
  const response = {
    type: MessageType.ResponsePlayerTyping,
    playerID,
    playerName,
    isTyping,
  };
  for (const player of [...lobby.players]) {
    // Don't send to the player who is typing
    if (player.id === playerID) continue;
    sendResponse(player, response);
  }
}

export function broadcastLobbyChatMessage(lobby: Lobby, msg: LobbyChatMessage): void {
  broadcastToLobbyPlayers(lobby, {
    type: MessageType.ResponseLobbyChatMessage,
    lobbyID: lobby.id,
    senderName: msg.senderName,
    senderID: msg.senderID,
    content: msg.content,
  });
}
