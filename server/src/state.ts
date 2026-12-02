import type { Lobby, Player } from './types.ts';

// In-memory server state. Node runs handlers on a single thread,
// so unlike the Go version no locks are needed around these maps.

/** lobbyID -> lobby */
export const lobbies = new Map<string, Lobby>();

/** playerID -> player */
export const activePlayers = new Map<string, Player>();

/** playerID -> lobbyIDs they are invited to */
export const pendingInvites = new Map<string, string[]>();

export function removePendingInvite(playerID: string, lobbyID: string): void {
  const invites = pendingInvites.get(playerID);
  if (!invites) return;
  const remaining = invites.filter((id) => id !== lobbyID);
  if (remaining.length === 0) {
    pendingInvites.delete(playerID);
  } else {
    pendingInvites.set(playerID, remaining);
  }
}
