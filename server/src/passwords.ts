import os from 'node:os';
import { WorkerPool } from './workers/workerPool.ts';

// bcrypt runs in a small pool of worker threads (one per spare CPU core, at most 4)
let pool: WorkerPool | null = null;
const workerExt = import.meta.url.endsWith('.ts') ? '.ts' : '.js';

function getPool(): WorkerPool {
  if (!pool) {
    const size = Math.max(1, Math.min(4, os.availableParallelism() - 1));
    pool = new WorkerPool(new URL(`./workers/passwordWorker${workerExt}`, import.meta.url), size);
  }
  return pool;
}

export const hashPassword = (password: string): Promise<string> =>
  getPool().call<string>('hash', password);

export const verifyPassword = (password: string, hash: string): Promise<boolean> =>
  getPool().call<boolean>('compare', password, hash);

export async function closePasswordWorkers(): Promise<void> {
  if (pool) await pool.close();
  pool = null;
}
