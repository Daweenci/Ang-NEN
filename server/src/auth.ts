import { Router } from 'express';
import type { Request, Response } from 'express';
import { MessageType } from './messageTypes.ts';
import {
  createPlayer,
  getLoginData,
  updateLastLogin,
  createSession,
  rotateRefreshToken,
  revokeSessionByToken,
} from './database.ts';
import { hashPassword, verifyPassword } from './passwords.ts';
import { generateJWT } from './jwt.ts';
import { setSessionCookies, clearSessionCookies, getRefreshToken } from './session.ts';
import { closeSessionConnection } from './util.ts';

export const authRouter = Router();

interface Credentials {
  name: string;
  password: string;
}

function readCredentials(req: Request): Credentials | null {
  const body = req.body as { name?: unknown; password?: unknown } | undefined;
  const { name, password } = body ?? {};
  if (typeof name !== 'string' || typeof password !== 'string') {
    return null;
  }
  const trimmedName = name.trim();
  if (!trimmedName || !password.trim()) {
    return null;
  }
  return { name: trimmedName, password };
}

// Starts a new session: refresh token family + access token, both as cookies.
// The tokens never appear in a response body.
async function startSession(res: Response, playerID: string): Promise<void> {
  const { familyID, token: refreshToken } = await createSession(playerID);
  setSessionCookies(res, generateJWT(playerID, familyID), refreshToken);
}

// Express 5 forwards rejected promises from async handlers automatically to the error middleware
authRouter.post('/login', async (req: Request, res: Response): Promise<void> => {
  const creds = readCredentials(req);
  if (!creds) {
    res
      .status(400)
      .json({ type: MessageType.ResponseLoginFailed, message: 'Username and password required' });
    return;
  }

  // database worker + password worker: the event loop stays free meanwhile
  const login = await getLoginData(creds.name);
  if (!login || !(await verifyPassword(creds.password, login.password_hash))) {
    res
      .status(401)
      .json({ type: MessageType.ResponseLoginFailed, message: 'Invalid username or password' });
    return;
  }

  updateLastLogin(login.id).catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    console.log(`Failed to update last login for player ${login.id}: ${message}`);
  });
  await startSession(res, login.id);
  res.status(200).json({ type: MessageType.ResponseLoginSuccessful, message: 'Login successful' });
});

authRouter.post('/register', async (req: Request, res: Response): Promise<void> => {
  const creds = readCredentials(req);
  if (!creds) {
    res
      .status(400)
      .json({ type: MessageType.ResponseRegisterFailed, message: 'Username and password required' });
    return;
  }

  const passwordHash = await hashPassword(creds.password);
  let playerID: string;
  try {
    playerID = await createPlayer(creds.name, passwordHash);
  } catch (err) {
    if (err instanceof Error && err.name === 'UsernameTakenError') {
      res.status(400).json({ type: MessageType.ResponseRegisterFailed, message: 'Username already taken' });
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    console.log(`Registration error: ${message}`);
    res.status(500).json({ type: MessageType.ResponseRegisterFailed, message: 'Registration failed' });
    return;
  }

  await startSession(res, playerID);
  res.status(201).json({ type: MessageType.ResponseRegisterSuccessful, message: 'Registration successful' });
});

// Issues a new access token and rotates the refresh token
authRouter.post('/auth/refresh', async (req: Request, res: Response): Promise<void> => {
  const refreshToken = getRefreshToken(req);
  const result = refreshToken ? await rotateRefreshToken(refreshToken) : ({ status: 'invalid' } as const);

  if (result.status === 'ok') {
    setSessionCookies(res, generateJWT(result.playerID, result.familyID), result.token);
    res.status(200).json({ message: 'Session refreshed' });
    return;
  }
  if (result.status === 'grace') {
    // A parallel request (other tab) just rotated this token and its response
    // already carries the new cookies; nothing to do here.
    res.status(200).json({ message: 'Session already refreshed' });
    return;
  }
  clearSessionCookies(res);
  res.status(401).json({ message: 'Session expired' });
});

// Ends the session on the server: revokes the refresh tokens and closes the
// WebSocket connection that belongs to this session
authRouter.post('/auth/logout', async (req: Request, res: Response): Promise<void> => {
  const refreshToken = getRefreshToken(req);
  const sessionID = refreshToken ? await revokeSessionByToken(refreshToken) : null;
  if (sessionID) closeSessionConnection(sessionID);
  clearSessionCookies(res);
  res.status(204).end();
});
