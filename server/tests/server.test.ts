import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { initDB, closeDB, getDB } from '../src/db.ts';
import { createPlayer } from '../src/playerStore.ts';
import { createSession, rotateRefreshToken } from '../src/refreshTokenStore.ts';
import { httpLogger } from '../src/middleware/logger.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = path.resolve(__dirname, '..');

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to get free port'));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function startServerProcess(
  command: string,
  args: string[],
  env: Record<string, string>
): Promise<{ child: ChildProcess; output: string[] }> {
  return new Promise((resolve, reject) => {
    const output: string[] = [];
    const child = spawn(command, args, {
      cwd: SERVER_DIR,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const timeout = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Server failed to start in time. Output:\n${output.join('')}`));
    }, 10_000);

    const onData = (chunk: Buffer): void => {
      const text = chunk.toString();
      output.push(text);
      if (text.includes('Server started on :')) {
        clearTimeout(timeout);
        resolve({ child, output });
      }
    };

    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('exit', (code) => {
      clearTimeout(timeout);
      reject(new Error(`Server exited prematurely (${code}). Output:\n${output.join('')}`));
    });
  });
}

async function stopServerProcess(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.killed || child.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve();
    }, 5_000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

function extractCookies(setCookieHeaders: string[]): Record<string, { value: string; attrs: string }> {
  const result: Record<string, { value: string; attrs: string }> = {};
  for (const header of setCookieHeaders) {
    const [pair, ...rest] = header.split(';');
    const eqIdx = pair.indexOf('=');
    if (eqIdx === -1) continue;
    const name = pair.slice(0, eqIdx).trim();
    const value = pair.slice(eqIdx + 1).trim();
    result[name] = { value, attrs: rest.map((s) => s.trim()).join('; ') };
  }
  return result;
}

class TestWsClient {
  readonly ws: WebSocket;
  private readonly messages: Record<string, unknown>[] = [];
  private readonly waiters: Array<{
    predicate: (msg: Record<string, unknown>) => boolean;
    resolve: (msg: Record<string, unknown>) => void;
    reject: (err: Error) => void;
  }> = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on('message', (data) => {
      const parsed = JSON.parse(data.toString()) as Record<string, unknown>;
      const idx = this.waiters.findIndex((w) => w.predicate(parsed));
      if (idx !== -1) {
        const [waiter] = this.waiters.splice(idx, 1);
        waiter.resolve(parsed);
      } else {
        this.messages.push(parsed);
      }
    });
  }

  static connect(url: string, sessionCookie: string, origin: string): Promise<TestWsClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, {
        headers: {
          Cookie: `session=${sessionCookie}`,
          Origin: origin,
        },
      });
      const client = new TestWsClient(ws);
      ws.once('open', () => resolve(client));
      ws.once('error', (err) => reject(err));
      ws.once('unexpected-response', (_req, res) => {
        reject(new Error(`Unexpected status ${res.statusCode}`));
      });
    });
  }

  send(payload: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(payload));
  }

  waitFor(type: string, timeoutMs = 4000): Promise<Record<string, unknown>> {
    return this.waitForMatch((msg) => msg.type === type, type, timeoutMs);
  }

  waitForMatch(
    predicate: (msg: Record<string, unknown>) => boolean,
    label = 'message',
    timeoutMs = 4000
  ): Promise<Record<string, unknown>> {
    const existingIdx = this.messages.findIndex(predicate);
    if (existingIdx !== -1) {
      return Promise.resolve(this.messages.splice(existingIdx, 1)[0]);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.resolve === wrappedResolve);
        if (idx !== -1) this.waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for ${label}`));
      }, timeoutMs);

      const wrappedResolve = (msg: Record<string, unknown>): void => {
        clearTimeout(timer);
        resolve(msg);
      };
      this.waiters.push({ predicate, resolve: wrappedResolve, reject });
    });
  }

  drain(type?: string): Record<string, unknown>[] {
    if (!type) return this.messages.splice(0);
    const matched: Record<string, unknown>[] = [];
    for (let i = this.messages.length - 1; i >= 0; i--) {
      if (this.messages[i].type === type) {
        matched.unshift(...this.messages.splice(i, 1));
      }
    }
    return matched;
  }

  waitForClose(timeoutMs = 4000): Promise<{ code: number; reason: string }> {
    if (this.ws.readyState === WebSocket.CLOSED) {
      return Promise.resolve({ code: 1005, reason: '' });
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for WS close')), timeoutMs);
      this.ws.once('close', (code, reason) => {
        clearTimeout(timer);
        resolve({ code, reason: reason.toString() });
      });
    });
  }

  close(): void {
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
      this.ws.close();
    }
  }
}

function rawUpgradeStatus(url: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const httpUrl = url.replace(/^ws/, 'http');
    const req = http.request(httpUrl, {
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version': '13',
        ...headers,
      },
    });
    req.on('response', (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('upgrade', (_res, socket) => {
      socket.destroy();
      resolve(101);
    });
    req.on('error', reject);
    req.end();
  });
}

describe('Web Lobby Backend (TypeScript + Express 5 + ws + SQLite)', () => {
  let port = 0;
  let baseUrl = '';
  let wsUrl = '';
  let dbPath = '';
  let spaDir = '';
  let serverChild: ChildProcess | undefined;

  before(async () => {
    port = await getFreePort();
    baseUrl = `http://localhost:${port}`;
    wsUrl = `ws://localhost:${port}/ws`;
    dbPath = path.join(os.tmpdir(), `ang-nen-test-${process.pid}-${Date.now()}.db`);
    spaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ang-nen-spa-'));
    fs.writeFileSync(path.join(spaDir, 'index.html'), '<!doctype html><html><body>SPA</body></html>');
    fs.writeFileSync(path.join(spaDir, 'app.js'), 'console.log("ok");');

    const started = await startServerProcess('node', ['dist/index.js'], {
      PORT: String(port),
      DB_PATH: dbPath,
      CLIENT_DIST_DIR: spaDir,
      JWT_SECRET: 'test-secret-for-ang-nen-seminar-paper-2026',
      ALLOWED_ORIGINS: baseUrl,
      ACCESS_TOKEN_TTL_SECONDS: '900',
      NODE_ENV: 'test',
    });
    serverChild = started.child;
  });

  after(async () => {
    await stopServerProcess(serverChild);
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        fs.unlinkSync(`${dbPath}${suffix}`);
      } catch {
        // ignore missing temp files
      }
    }
    if (spaDir) {
      fs.rmSync(spaDir, { recursive: true, force: true });
    }
  });

  async function registerUser(name: string, password = 'secret123'): Promise<{
    session: string;
    refresh: string;
    cookies: Record<string, { value: string; attrs: string }>;
  }> {
    const res = await fetch(`${baseUrl}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, password }),
    });
    assert.equal(res.status, 201);
    const body = (await res.json()) as { type: string };
    assert.equal(body.type, 'register_successful');
    assert.equal('token' in body, false);

    const cookies = extractCookies(res.headers.getSetCookie());
    assert.ok(cookies.session?.value);
    assert.ok(cookies.refresh?.value);
    assert.match(cookies.session.attrs, /HttpOnly/i);
    assert.match(cookies.session.attrs, /SameSite=Strict/i);
    assert.match(cookies.session.attrs, /Path=\//i);
    assert.match(cookies.refresh.attrs, /HttpOnly/i);
    assert.match(cookies.refresh.attrs, /SameSite=Strict/i);
    assert.match(cookies.refresh.attrs, /Path=\/auth/i);
    return { session: cookies.session.value, refresh: cookies.refresh.value, cookies };
  }

  it('serves built React SPA on / and Express 5 catch-all routes', async () => {
    const rootRes = await fetch(`${baseUrl}/`);
    assert.equal(rootRes.status, 200);
    const rootHtml = await rootRes.text();
    assert.match(rootHtml, /<!doctype html>/i);

    const assetRes = await fetch(`${baseUrl}/app.js`);
    assert.equal(assetRes.status, 200);
    assert.match(await assetRes.text(), /console\.log\("ok"\)/);

    const spaRes = await fetch(`${baseUrl}/unknown/client/route`);
    assert.equal(spaRes.status, 200);
    const spaHtml = await spaRes.text();
    assert.match(spaHtml, /<!doctype html>/i);
  });

  it('validates REST registration, login, and malformed JSON error handling', async () => {
    const badJson = await fetch(`${baseUrl}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not-valid-json',
    });
    assert.equal(badJson.status, 400);

    const missingCreds = await fetch(`${baseUrl}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'alice', password: '' }),
    });
    assert.equal(missingCreds.status, 400);

    await registerUser('alice', 'alice-pass');

    const dupReg = await fetch(`${baseUrl}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'alice', password: 'other' }),
    });
    assert.equal(dupReg.status, 400);

    const wrongLogin = await fetch(`${baseUrl}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'alice', password: 'wrong' }),
    });
    assert.equal(wrongLogin.status, 401);

    const okLogin = await fetch(`${baseUrl}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'alice', password: 'alice-pass' }),
    });
    assert.equal(okLogin.status, 200);
    const loginCookies = extractCookies(okLogin.headers.getSetCookie());
    assert.ok(loginCookies.session?.value);
    assert.ok(loginCookies.refresh?.value);
  });

  it('rotates refresh tokens, honors 30s grace window, and revokes WS + session on logout', async () => {
    const user = await registerUser('rotator');
    const ws = await TestWsClient.connect(wsUrl, user.session, baseUrl);
    const welcome = await ws.waitFor('welcome');
    assert.equal((welcome.player as { name: string }).name, 'rotator');

    // First refresh rotates token
    const refresh1 = await fetch(`${baseUrl}/auth/refresh`, {
      method: 'POST',
      headers: { Cookie: `refresh=${user.refresh}` },
    });
    assert.equal(refresh1.status, 200);
    const rotatedCookies = extractCookies(refresh1.headers.getSetCookie());
    assert.ok(rotatedCookies.refresh?.value);
    assert.notEqual(rotatedCookies.refresh.value, user.refresh);

    // Parallel tab replay within 30s grace period gets 200 without revoking
    const graceRefresh = await fetch(`${baseUrl}/auth/refresh`, {
      method: 'POST',
      headers: { Cookie: `refresh=${user.refresh}` },
    });
    assert.equal(graceRefresh.status, 200);

    // Newly issued token remains valid until logout
    const closePromise = ws.waitForClose();
    const logoutRes = await fetch(`${baseUrl}/auth/logout`, {
      method: 'POST',
      headers: { Cookie: `refresh=${rotatedCookies.refresh.value}` },
    });
    assert.equal(logoutRes.status, 204);

    const closeEvent = await closePromise;
    assert.equal(closeEvent.code, 4000);

    const afterLogout = await fetch(`${baseUrl}/auth/refresh`, {
      method: 'POST',
      headers: { Cookie: `refresh=${rotatedCookies.refresh.value}` },
    });
    assert.equal(afterLogout.status, 401);
  });

  it('enforces Origin check (403), JWT cookie check (401), and Duplicate login eviction (1008)', async () => {
    const user = await registerUser('wsguard');

    const badOrigin = await rawUpgradeStatus(wsUrl, {
      Cookie: `session=${user.session}`,
      Origin: 'https://evil.example',
    });
    assert.equal(badOrigin, 403);

    const missingCookie = await rawUpgradeStatus(wsUrl, {
      Origin: baseUrl,
    });
    assert.equal(missingCookie, 401);

    const badJwt = await rawUpgradeStatus(wsUrl, {
      Cookie: 'session=invalid.jwt.token',
      Origin: baseUrl,
    });
    assert.equal(badJwt, 401);

    const ws1 = await TestWsClient.connect(wsUrl, user.session, baseUrl);
    await ws1.waitFor('welcome');

    const close1Promise = ws1.waitForClose();
    const ws2 = await TestWsClient.connect(wsUrl, user.session, baseUrl);
    await ws2.waitFor('welcome');

    const close1 = await close1Promise;
    assert.equal(close1.code, 1008);
    assert.equal(close1.reason, 'Duplicate login');
    ws2.close();
  });

  it('handles full lobby, ready-state, typing deduplication, friends, invites, private chat, and offline status', async () => {
    const dave = await registerUser('david_test');
    const selim = await registerUser('selim_test');

    const wsDave = await TestWsClient.connect(wsUrl, dave.session, baseUrl);
    const wsSelim = await TestWsClient.connect(wsUrl, selim.session, baseUrl);
    const welcomeDave = await wsDave.waitFor('welcome');
    const welcomeSelim = await wsSelim.waitFor('welcome');

    const daveId = (welcomeDave.player as { id: string }).id;
    const selimId = (welcomeSelim.player as { id: string }).id;

    // 1. Create password-protected lobby -> real-time lobby_list push to Selim
    wsDave.send({
      type: 'create_lobby',
      lobbyName: 'Testrunde',
      maxPlayers: 4,
      isPrivate: true,
      password: 'secret',
    });
    const created = await wsDave.waitFor('lobby_created');
    const lobbyId = (created.lobby as { id: string }).id;
    const lobbyListSelim = await wsSelim.waitForMatch(
      (m) => m.type === 'lobby_list' && (m.lobbies as Array<{ id: string }>).some((l) => l.id === lobbyId),
      'lobby_list with Testrunde'
    );
    assert.equal((lobbyListSelim.lobbies as unknown[]).length >= 1, true);

    // 2. Wrong password rejected
    wsSelim.send({ type: 'join_lobby', lobbyID: lobbyId, password: 'wrong' });
    const joinFailed = await wsSelim.waitFor('join_lobby_failed');
    assert.equal(joinFailed.message, 'Incorrect password');

    // 3. Friend request -> accept -> live online status & invite bypasses password
    wsDave.send({ type: 'add_friend', friendName: 'selim_test' });
    const reqSent = await wsDave.waitFor('friend_request_sent');
    assert.equal(reqSent.success, true);
    const reqRecv = await wsSelim.waitFor('friend_request_received');
    assert.equal((reqRecv.player as { id: string }).id, daveId);

    wsSelim.send({ type: 'accept_friend_request', friendID: daveId, acceptRequest: true });
    const accepted = await wsDave.waitFor('friend_request_accepted');
    assert.equal((accepted.friend as { id: string }).id, selimId);
    await wsSelim.waitFor('friends_list');

    // Invite Selim to password-protected lobby
    wsDave.send({ type: 'invite_to_lobby', lobbyID: lobbyId, friendID: selimId });
    const inviteSent = await wsDave.waitFor('invite_sent');
    assert.equal(inviteSent.success, true);
    const inviteRecv = await wsSelim.waitFor('invite_received');
    assert.equal(inviteRecv.lobbyID, lobbyId);

    // Join without password using pending invite
    wsSelim.send({ type: 'join_lobby', lobbyID: lobbyId, password: '' });
    const joinOk = await wsSelim.waitFor('join_lobby_successful');
    assert.equal((joinOk.lobby as { id: string }).id, lobbyId);
    await wsDave.waitForMatch(
      (m) => m.type === 'lobby_updated' && ((m.lobby as { players: unknown[] }).players.length === 2),
      'lobby_updated with 2 players'
    );

    // 4. Ready state toggle
    wsSelim.send({ type: 'start_game', lobbyID: lobbyId });
    const readyUpdate = await wsDave.waitForMatch(
      (m) => m.type === 'lobby_updated' && ((m.lobby as { gameStart: unknown[] }).gameStart.length === 1),
      'lobby_updated gameStart=1'
    );
    assert.equal((readyUpdate.lobby as { gameStart: Array<{ playerID: string }> }).gameStart[0].playerID, selimId);

    wsSelim.send({ type: 'cancel_game', lobbyID: lobbyId });
    await wsDave.waitForMatch(
      (m) => m.type === 'lobby_updated' && ((m.lobby as { gameStart: unknown[] }).gameStart.length === 0),
      'lobby_updated gameStart=0'
    );

    // 5. Lobby chat + typing deduplication (stopped typing emitted only once)
    wsSelim.drain('player_typing');
    wsDave.send({ type: 'started_typing', lobbyID: lobbyId, isTyping: true });
    const typingStart = await wsSelim.waitForMatch(
      (m) => m.type === 'player_typing' && m.isTyping === true,
      'typing start'
    );
    assert.equal(typingStart.playerID, daveId);

    wsDave.send({ type: 'send_lobby_chat_message', lobbyID: lobbyId, content: 'Hallo Selim!' });
    wsDave.send({ type: 'started_typing', lobbyID: lobbyId, isTyping: false });

    const chatMsg = await wsSelim.waitFor('lobby_chat_message');
    assert.equal(chatMsg.content, 'Hallo Selim!');
    const typingStop = await wsSelim.waitForMatch(
      (m) => m.type === 'player_typing' && m.isTyping === false,
      'typing stop'
    );
    assert.equal(typingStop.playerID, daveId);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(wsSelim.drain('player_typing').length, 0);

    // 6. Private chat + persistence
    wsDave.send({ type: 'send_private_message', friendID: selimId, content: 'Geheime Nachricht' });
    const echo = await wsDave.waitFor('private_message');
    assert.equal(echo.friendID, selimId);
    const livePm = await wsSelim.waitFor('private_message');
    assert.equal(livePm.friendID, daveId);
    assert.equal((livePm.message as { content: string }).content, 'Geheime Nachricht');

    wsSelim.send({ type: 'get_private_messages', friendID: daveId });
    const history = await wsSelim.waitFor('private_messages');
    assert.equal((history.messages as Array<{ content: string }>).length, 1);
    assert.equal((history.messages as Array<{ content: string }>)[0].content, 'Geheime Nachricht');

    // 7. Leave lobby, test offline/online notification, then remove friend
    wsSelim.send({ type: 'leave_lobby', lobbyID: lobbyId });
    await wsSelim.waitFor('lobby_left');
    wsDave.send({ type: 'leave_lobby', lobbyID: lobbyId });
    await wsDave.waitFor('lobby_left');

    await wsSelim.waitForMatch(
      (m) => m.type === 'lobby_list' && !(m.lobbies as Array<{ id: string }>).some((l) => l.id === lobbyId),
      'lobby_list without deleted Testrunde'
    );

    wsDave.close();
    const offlineEvent = await wsSelim.waitForMatch(
      (m) =>
        m.type === 'friend_online_status' &&
        (m.friend as { id: string; isOnline: boolean }).id === daveId &&
        (m.friend as { isOnline: boolean }).isOnline === false,
      'friend offline notification'
    );
    assert.equal((offlineEvent.friend as { isOnline: boolean }).isOnline, false);

    const wsDave2 = await TestWsClient.connect(wsUrl, dave.session, baseUrl);
    await wsDave2.waitFor('welcome');
    const onlineEvent = await wsSelim.waitForMatch(
      (m) =>
        m.type === 'friend_online_status' &&
        (m.friend as { id: string; isOnline: boolean }).id === daveId &&
        (m.friend as { isOnline: boolean }).isOnline === true,
      'friend online notification'
    );
    assert.equal((onlineEvent.friend as { isOnline: boolean }).isOnline, true);

    wsDave2.send({ type: 'remove_friend', friendID: selimId });
    const removed = await wsDave2.waitFor('friend_removed');
    assert.equal(removed.friendID, selimId);
    const updatedFriends = await wsSelim.waitFor('friends_list');
    assert.equal((updatedFriends.friendsList as unknown[]).length, 0);

    wsDave2.close();
    wsSelim.close();
  });

  it('handles concurrent bcrypt registrations without blocking active WebSocket messages', async () => {
    const probeUser = await registerUser('wsprobe');
    const wsProbe = await TestWsClient.connect(wsUrl, probeUser.session, baseUrl);
    await wsProbe.waitFor('welcome');

    const regPromises = Array.from({ length: 6 }, (_, i) =>
      registerUser(`concurrent_${i}`, 'pw123456')
    );

    // Let bcrypt workers begin hashing, then measure WS round-trip latency
    await new Promise((r) => setTimeout(r, 20));
    const startMs = performance.now();
    wsProbe.send({
      type: 'create_lobby',
      lobbyName: 'ParallelCheck',
      maxPlayers: 2,
      isPrivate: false,
      password: '',
    });

    const created = await wsProbe.waitFor('lobby_created');
    const wsLatencyMs = performance.now() - startMs;
    assert.equal((created.lobby as { name: string }).name, 'ParallelCheck');
    assert.ok(wsLatencyMs < 250, `Expected WS round-trip < 250ms during bcrypt load, got ${wsLatencyMs.toFixed(1)}ms`);

    await Promise.all(regPromises);
    wsProbe.close();
  });

  it('rejects self-invites, non-friend invites, and non-member lobby actions', async () => {
    const uA = await registerUser('authz_a');
    const uB = await registerUser('authz_b');
    const wsA = await TestWsClient.connect(wsUrl, uA.session, baseUrl);
    const wsB = await TestWsClient.connect(wsUrl, uB.session, baseUrl);
    await wsA.waitFor('welcome');
    const wB = await wsB.waitFor('welcome');
    const idB = (wB.player as { id: string }).id;

    wsA.send({
      type: 'create_lobby',
      lobbyName: 'SecretLobby',
      maxPlayers: 4,
      isPrivate: true,
      password: 'topsecret',
    });
    const created = await wsA.waitFor('lobby_created');
    const lobbyID = (created.lobby as { id: string }).id;

    // Non-member cannot invite themselves or join without password
    wsB.send({ type: 'invite_to_lobby', lobbyID, friendID: idB });
    const invSelf = await wsB.waitFor('invite_sent');
    assert.equal(invSelf.success, false);

    wsB.send({ type: 'join_lobby', lobbyID, password: '' });
    const joinDenied = await wsB.waitFor('join_lobby_failed');
    assert.equal(joinDenied.message, 'Incorrect password');

    // Member cannot invite a non-friend
    wsA.send({ type: 'invite_to_lobby', lobbyID, friendID: idB });
    const invNonFriend = await wsA.waitFor('invite_sent');
    assert.equal(invNonFriend.success, false);

    // Non-member cannot toggle ready, leave, or emit typing in someone else's lobby
    wsA.drain();
    wsB.send({ type: 'start_game', lobbyID });
    const errStart = await wsB.waitFor('error');
    assert.equal(errStart.error, 'You are not in this lobby');

    wsB.send({ type: 'cancel_game', lobbyID });
    const errCancel = await wsB.waitFor('error');
    assert.equal(errCancel.error, 'You are not in this lobby');

    wsB.send({ type: 'leave_lobby', lobbyID });
    const errLeave = await wsB.waitFor('error');
    assert.equal(errLeave.error, 'You are not in this lobby');

    wsB.send({ type: 'started_typing', lobbyID, isTyping: true });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(wsA.drain('player_typing').length, 0);
    assert.equal(wsA.drain('lobby_updated').length, 0);

    wsA.close();
    wsB.close();
  });

  it('keeps lobby state consistent on failed joins, lobby creation, and invalid inputs', async () => {
    const uA = await registerUser('state_a');
    const uB = await registerUser('state_b');
    const wsA = await TestWsClient.connect(wsUrl, uA.session, baseUrl);
    const wsB = await TestWsClient.connect(wsUrl, uB.session, baseUrl);
    const wA = await wsA.waitFor('welcome');
    const idA = (wA.player as { id: string }).id;
    await wsB.waitFor('welcome');

    // Invalid create_lobby payloads rejected
    wsA.send({ type: 'create_lobby', lobbyName: '   ', maxPlayers: 2, isPrivate: false, password: '' });
    assert.equal((await wsA.waitFor('error')).error, 'Invalid lobby name');
    wsA.send({ type: 'create_lobby', lobbyName: 'BadCount', maxPlayers: 0, isPrivate: false, password: '' });
    assert.equal((await wsA.waitFor('error')).error, 'Invalid max players');
    wsA.send({ type: 'create_lobby', lobbyName: 'BadCount5', maxPlayers: 5, isPrivate: false, password: '' });
    assert.equal((await wsA.waitFor('error')).error, 'Invalid max players');
    wsA.send({ type: 'create_lobby', lobbyName: 'NoPw', maxPlayers: 2, isPrivate: true, password: '   ' });
    assert.equal((await wsA.waitFor('error')).error, 'Private lobby requires a password');

    // A creates PrivateTarget, B creates StayHere
    wsA.send({ type: 'create_lobby', lobbyName: 'PrivateTarget', maxPlayers: 2, isPrivate: true, password: 'pw' });
    const targetId = ((await wsA.waitFor('lobby_created')).lobby as { id: string }).id;
    wsB.send({ type: 'create_lobby', lobbyName: 'StayHere', maxPlayers: 2, isPrivate: false, password: '' });
    const stayId = ((await wsB.waitFor('lobby_created')).lobby as { id: string }).id;

    // B attempts to join PrivateTarget with wrong password -> rejected AND StayHere preserved
    wsA.drain();
    wsB.send({ type: 'join_lobby', lobbyID: targetId, password: 'wrong' });
    assert.equal((await wsB.waitFor('join_lobby_failed')).message, 'Incorrect password');

    // B sends chat message in StayHere to prove B is still a member of StayHere
    wsB.send({ type: 'send_lobby_chat_message', lobbyID: stayId, content: 'Still here' });
    const stayChat = await wsB.waitFor('lobby_chat_message');
    assert.equal(stayChat.lobbyID, stayId);

    // Invalid lobby chat messages rejected
    wsB.send({ type: 'send_lobby_chat_message', lobbyID: stayId, content: '   ' });
    assert.equal((await wsB.waitFor('error')).error, 'Invalid message');
    wsB.send({ type: 'send_lobby_chat_message', lobbyID: stayId, content: 'x'.repeat(2001) });
    assert.equal((await wsB.waitFor('error')).error, 'Invalid message');

    // Joining non-existent lobby returns join_lobby_failed
    wsB.send({ type: 'join_lobby', lobbyID: 'missing-lobby-id', password: '' });
    assert.equal((await wsB.waitFor('join_lobby_failed')).message, 'Lobby not found');

    // Creating a second lobby automatically removes A from PrivateTarget (player only in one lobby)
    wsB.drain('lobby_list');
    wsA.send({ type: 'create_lobby', lobbyName: 'SecondLobby', maxPlayers: 2, isPrivate: false, password: '' });
    const secondId = ((await wsA.waitFor('lobby_created')).lobby as { id: string }).id;
    const latestList = await wsB.waitForMatch(
      (m) => m.type === 'lobby_list' && (m.lobbies as Array<{ id: string }>).some((l) => l.id === secondId),
      'lobby_list containing SecondLobby'
    );
    const aLobbies = (latestList.lobbies as Array<{ id: string; players: Array<{ id: string }> }>).filter((l) =>
      l.players.some((p) => p.id === idA)
    );
    assert.equal(aLobbies.length, 1);
    assert.equal(aLobbies[0].id, secondId);

    wsA.close();
    wsB.close();
  });

  it('clears lobby typing indicator immediately when a typing player disconnects', async () => {
    const uA = await registerUser('type_a');
    const uB = await registerUser('type_b');
    const wsA = await TestWsClient.connect(wsUrl, uA.session, baseUrl);
    const wsB = await TestWsClient.connect(wsUrl, uB.session, baseUrl);
    await wsA.waitFor('welcome');
    const wB = await wsB.waitFor('welcome');
    const idB = (wB.player as { id: string }).id;

    wsA.send({ type: 'create_lobby', lobbyName: 'TypingClean', maxPlayers: 2, isPrivate: false, password: '' });
    const lobbyID = ((await wsA.waitFor('lobby_created')).lobby as { id: string }).id;
    wsB.send({ type: 'join_lobby', lobbyID, password: '' });
    await wsB.waitFor('join_lobby_successful');

    wsA.drain();
    wsB.send({ type: 'started_typing', lobbyID, isTyping: true });
    await wsA.waitForMatch((m) => m.type === 'player_typing' && m.isTyping === true, 'typing true');

    const closeStartMs = performance.now();
    wsB.close();
    const typingFalse = await wsA.waitForMatch(
      (m) => m.type === 'player_typing' && m.playerID === idB && m.isTyping === false,
      'typing false on disconnect',
      1000
    );
    const elapsedMs = performance.now() - closeStartMs;
    assert.equal(typingFalse.isTyping, false);
    assert.ok(elapsedMs < 1000, `Expected immediate typing cleanup < 1000ms, got ${elapsedMs.toFixed(1)}ms`);

    wsA.close();
  });

  it('clears mutual friend requests on accept, sanitizes auth errors, and rejects JSON arrays', async () => {
    const uA = await registerUser('mutual_a');
    const uB = await registerUser('mutual_b');
    const wsA = await TestWsClient.connect(wsUrl, uA.session, baseUrl);
    const wsB = await TestWsClient.connect(wsUrl, uB.session, baseUrl);
    const wA = await wsA.waitFor('welcome');
    const idA = (wA.player as { id: string }).id;
    await wsB.waitFor('welcome');

    // Mutual friend requests
    wsA.send({ type: 'add_friend', friendName: 'mutual_b' });
    await wsA.waitFor('friend_request_sent');
    await wsB.waitFor('friend_request_received');

    wsB.send({ type: 'add_friend', friendName: 'mutual_a' });
    await wsB.waitFor('friend_request_sent');
    await wsA.waitFor('friend_request_received');

    wsA.drain();
    wsB.send({ type: 'accept_friend_request', friendID: idA, acceptRequest: true });
    const pendingA = await wsA.waitFor('pending_friend_requests');
    assert.deepEqual(pendingA.pendingFriendRequests, []);
    await wsA.waitFor('friend_request_accepted');
    const pendingB = await wsB.waitFor('pending_friend_requests');
    assert.deepEqual(pendingB.pendingFriendRequests, []);

    // Duplicate registration must not leak raw SQLite errors
    const dupRes = await fetch(`${baseUrl}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'mutual_a', password: 'other' }),
    });
    assert.equal(dupRes.status, 400);
    const dupBody = (await dupRes.json()) as { message: string };
    assert.equal(dupBody.message, 'Username already taken');
    assert.equal(/SQLITE|UNIQUE/i.test(dupBody.message), false);

    // Whitespace-only credentials rejected
    const wsCreds = await fetch(`${baseUrl}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '   ', password: '   ' }),
    });
    assert.equal(wsCreds.status, 400);

    // JSON array over WS rejected as invalid format
    wsA.ws.send('[]');
    const arrErr = await wsA.waitFor('error');
    assert.equal(arrErr.error, 'Invalid message format');

    wsA.close();
    wsB.close();
  });

  it('fails fast without JWT_SECRET and shuts down cleanly with open WebSockets', async () => {
    const emptySecretDb = path.join(os.tmpdir(), `ang-nen-nosecret-${process.pid}-${Date.now()}.db`);
    const missingSecretExit = await new Promise<{ code: number | null; output: string }>((resolve, reject) => {
      const chunks: string[] = [];
      const child = spawn('node', ['dist/index.js'], {
        cwd: SERVER_DIR,
        env: { ...process.env, PORT: '0', DB_PATH: emptySecretDb, JWT_SECRET: '', NODE_ENV: 'test' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error('Server without JWT_SECRET did not fail fast'));
      }, 4000);
      child.stdout?.on('data', (d) => chunks.push(d.toString()));
      child.stderr?.on('data', (d) => chunks.push(d.toString()));
      child.on('exit', (code) => {
        clearTimeout(timer);
        resolve({ code, output: chunks.join('') });
      });
    });
    assert.notEqual(missingSecretExit.code, 0);
    assert.match(missingSecretExit.output, /JWT_SECRET is not set/);

    // Dedicated server instance for SIGTERM shutdown test with active WS connection
    const sdPort = await getFreePort();
    const sdBase = `http://localhost:${sdPort}`;
    const sdWsUrl = `ws://localhost:${sdPort}/ws`;
    const sdDb = path.join(os.tmpdir(), `ang-nen-shutdown-${process.pid}-${Date.now()}.db`);
    let sdChild: ChildProcess | undefined;
    try {
      const started = await startServerProcess('node', ['dist/index.js'], {
        PORT: String(sdPort),
        DB_PATH: sdDb,
        JWT_SECRET: 'shutdown-test-secret-2026',
        ALLOWED_ORIGINS: sdBase,
        NODE_ENV: 'test',
      });
      sdChild = started.child;

      const regRes = await fetch(`${sdBase}/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'shutdown_u', password: 'pw123' }),
      });
      assert.equal(regRes.status, 201);
      const cookies = extractCookies(regRes.headers.getSetCookie());
      const ws = await TestWsClient.connect(sdWsUrl, cookies.session.value, sdBase);
      await ws.waitFor('welcome');

      const closePromise = ws.waitForClose(2000);
      const sigStart = performance.now();
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('Server SIGTERM shutdown hung > 1500ms')), 1500);
        sdChild!.once('exit', (code) => {
          clearTimeout(t);
          resolve(code);
        });
        sdChild!.kill('SIGTERM');
      });
      const shutdownMs = performance.now() - sigStart;
      const closeInfo = await closePromise;
      assert.equal(closeInfo.code, 1001);
      assert.equal(exitCode, 0);
      assert.ok(shutdownMs < 1500);
    } finally {
      await stopServerProcess(sdChild);
      for (const suffix of ['', '-wal', '-shm']) {
        try {
          fs.unlinkSync(`${sdDb}${suffix}`);
          fs.unlinkSync(`${emptySecretDb}${suffix}`);
        } catch {
          // ignore
        }
      }
    }
  });

  it('detects refresh token reuse outside grace window and revokes the token family', async () => {
    const unitDbPath = path.join(os.tmpdir(), `ang-nen-reuse-${process.pid}-${Date.now()}.db`);
    process.env.DB_PATH = unitDbPath;
    initDB();
    try {
      const playerID = createPlayer('reuse_user', 'hash');
      const { familyID, token: t1 } = createSession(playerID);
      const r1 = rotateRefreshToken(t1);
      assert.equal(r1.status, 'ok');

      // Simulate rotation older than 30 seconds
      getDB()
        .prepare(
          `UPDATE refresh_tokens SET revoked_at = datetime('now', '-60 seconds') WHERE family_id = ? AND revoke_reason = 'rotated'`
        )
        .run(familyID);

      const reuseAttempt = rotateRefreshToken(t1);
      assert.equal(reuseAttempt.status, 'invalid');

      // Entire family must now be revoked with reason 'reuse'
      const r2AfterReuse = rotateRefreshToken(r1.token);
      assert.equal(r2AfterReuse.status, 'invalid');

      const reasons = getDB()
        .prepare('SELECT revoke_reason FROM refresh_tokens WHERE family_id = ? ORDER BY id ASC')
        .all(familyID) as Array<{ revoke_reason: string | null }>;
      assert.deepEqual(
        reasons.map((r) => r.revoke_reason),
        ['rotated', 'reuse']
      );
    } finally {
      closeDB();
      delete process.env.DB_PATH;
      for (const suffix of ['', '-wal', '-shm']) {
        try {
          fs.unlinkSync(`${unitDbPath}${suffix}`);
        } catch {
          // ignore
        }
      }
    }
  });

  it('logs HTTP method, URL, status, and latency without leaking bodies or cookies', () => {
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (msg?: unknown) => logs.push(String(msg));
    try {
      const listeners: Record<string, () => void> = {};
      const middleware = httpLogger();
      let nextCalled = false;
      middleware(
        { method: 'POST', originalUrl: '/login', body: { password: 'top-secret-password' }, headers: { cookie: 'session=abc' } } as never,
        { statusCode: 200, on: (ev: string, fn: () => void) => { listeners[ev] = fn; } } as never,
        () => {
          nextCalled = true;
        }
      );
      assert.equal(nextCalled, true);
      listeners.finish();
      assert.equal(logs.length, 1);
      assert.match(logs[0], /^POST \/login -> 200 \(\d+\.\d ms\)$/);
      assert.equal(logs[0].includes('top-secret-password'), false);
      assert.equal(logs[0].includes('session=abc'), false);
    } finally {
      console.log = origLog;
    }
  });

  it('boots cleanly in tsx dev mode including TypeScript worker threads', async () => {
    const devPort = await getFreePort();
    const devDbPath = path.join(os.tmpdir(), `ang-nen-dev-${process.pid}-${Date.now()}.db`);
    const tsxBin = path.join(SERVER_DIR, 'node_modules/.bin/tsx');
    let devChild: ChildProcess | undefined;
    try {
      const started = await startServerProcess(tsxBin, ['src/index.ts'], {
        PORT: String(devPort),
        DB_PATH: devDbPath,
        JWT_SECRET: 'dev-mode-test-secret-key-2026',
        ALLOWED_ORIGINS: `http://localhost:${devPort}`,
        NODE_ENV: 'test',
      });
      devChild = started.child;

      const res = await fetch(`http://localhost:${devPort}/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'dev_smoke', password: 'pw123' }),
      });
      assert.equal(res.status, 201);
    } finally {
      await stopServerProcess(devChild);
      for (const suffix of ['', '-wal', '-shm']) {
        try {
          fs.unlinkSync(`${devDbPath}${suffix}`);
        } catch {
          // ignore
        }
      }
    }
  });
});
