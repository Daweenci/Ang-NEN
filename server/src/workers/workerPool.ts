import { Worker } from 'node:worker_threads';
import type { WorkerRequest, WorkerResponse } from '../types.ts';

interface PendingTask {
  id: number;
  method: string;
  args: unknown[];
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
}

interface WorkerEntry {
  worker: Worker;
  task: PendingTask | null;
}

// Runs the functions of a worker script in a fixed number of worker threads,
// so that slow synchronous work (database, bcrypt) never blocks the event loop
// of the main thread. Every call returns a Promise; calls wait in a queue until
// a worker is free.
export class WorkerPool {
  private readonly scriptURL: URL;
  private readonly queue: PendingTask[] = [];
  private nextID = 0;
  private readonly workers: WorkerEntry[];
  private closing = false;

  constructor(scriptURL: URL, size: number) {
    this.scriptURL = scriptURL;
    this.workers = Array.from({ length: size }, () => this.spawn());
  }

  private spawn(): WorkerEntry {
    const entry: WorkerEntry = { worker: new Worker(this.scriptURL), task: null };
    entry.worker.on('message', ({ id, result, error }: WorkerResponse) => {
      const task = entry.task;
      if (!task || task.id !== id) return;
      entry.task = null;
      if (error) {
        const err = new Error(error.message);
        err.name = error.name; // e.g. FriendRequestExistsError
        task.reject(err);
      } else {
        task.resolve(result);
      }
      this.dispatch();
    });
    entry.worker.on('error', (err: Error) => {
      console.log(`Worker ${this.scriptURL.pathname} failed: ${err.message}`);
      entry.task?.reject(err);
      entry.task = null;
    });
    entry.worker.on('exit', (code: number) => {
      if (this.closing) return;
      // Replace a crashed worker so the pool keeps its size
      console.log(`Worker exited with code ${code}, restarting`);
      entry.task?.reject(new Error('worker exited'));
      const index = this.workers.indexOf(entry);
      if (index !== -1) this.workers[index] = this.spawn();
      this.dispatch();
    });
    return entry;
  }

  call<T = unknown>(method: string, ...args: unknown[]): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        id: this.nextID++,
        method,
        args,
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      this.dispatch();
    });
  }

  private dispatch(): void {
    for (const entry of this.workers) {
      if (entry.task || this.queue.length === 0) continue;
      const task = this.queue.shift();
      if (!task) continue;
      entry.task = task;
      const payload: WorkerRequest = { id: task.id, method: task.method, args: task.args };
      entry.worker.postMessage(payload);
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    await Promise.all(this.workers.map((entry) => entry.worker.terminate()));
  }
}
