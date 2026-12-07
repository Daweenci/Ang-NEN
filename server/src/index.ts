import dotenv from 'dotenv';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { Server } from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initDatabase, closeDatabase, deleteExpiredRefreshTokens } from './database.ts';
import { closePasswordWorkers } from './passwords.ts';
import { authRouter } from './auth.ts';
import { attachWebSocketServer } from './websocket.ts';
import { httpLogger } from './middleware/logger.ts';
import { assertJwtSecret } from './jwt.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// server/.env (never committed, see .env.example)
dotenv.config({ path: path.resolve(__dirname, '../.env') });
assertJwtSecret();

const CLIENT_DIST = process.env.CLIENT_DIST_DIR
  ? path.resolve(process.env.CLIENT_DIST_DIR)
  : path.resolve(__dirname, '../../client/dist');

// Starts the database worker (workers/dbWorker) and waits until the schema is loaded
await initDatabase();

// Expired refresh tokens are of no use anymore; remove them now and hourly
async function cleanUpRefreshTokens(): Promise<void> {
  try {
    const removed = await deleteExpiredRefreshTokens();
    if (removed) console.log(`Removed ${removed} expired refresh tokens`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.log(`Refresh token cleanup failed: ${message}`);
  }
}
cleanUpRefreshTokens();
setInterval(cleanUpRefreshTokens, 60 * 60 * 1000).unref();

const app = express();
// No CORS: client and API share one origin (in development via the Vite proxy),
// which is also what lets the session cookie stay SameSite=Strict.
app.use(express.json());
app.use(httpLogger({ enabled: process.env.NODE_ENV !== 'test' }));
app.use(authRouter);

// Serve the built React app (after `npm run build` in client/)
if (fs.existsSync(CLIENT_DIST)) {
  app.use(express.static(CLIENT_DIST));
  // Express 5 uses path-to-regexp v8, which requires named wildcard parameters
  app.get('/{*splat}', (_req: Request, res: Response) => {
    res.sendFile(path.join(CLIENT_DIST, 'index.html'));
  });
}

// Handles malformed JSON bodies (status 400) as well as forwarded async errors (500)
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (
    typeof err === 'object' &&
    err !== null &&
    'status' in err &&
    (err as { status?: unknown }).status === 400
  ) {
    res.status(400).json({ message: 'Invalid request' });
    return;
  }
  const message = err instanceof Error ? err.message : String(err);
  console.log(`Unhandled request error: ${message}`);
  if (!res.headersSent) {
    res.status(500).json({ message: 'Internal server error' });
  }
});

const server = new Server(app);
const wss = attachWebSocketServer(server);

const port = Number(process.env.PORT) || 4000;
server.listen(port, () => {
  console.log(`Server started on :${port}`);
});

let shuttingDown = false;
async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('Shutting down ...');

  for (const client of wss.clients) {
    client.close(1001, 'Server shutting down');
  }
  wss.close();

  const forceTimer = setTimeout(() => {
    for (const client of wss.clients) {
      client.terminate();
    }
    server.closeAllConnections?.();
  }, 500);
  forceTimer.unref();

  await new Promise<void>((resolve) => server.close(() => resolve()));
  clearTimeout(forceTimer);
  await Promise.allSettled([closeDatabase(), closePasswordWorkers()]);
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
