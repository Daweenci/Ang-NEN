import { parentPort } from 'node:worker_threads';
import type { WorkerRequest, WorkerResponse } from '../types.ts';

// Worker side of WorkerPool: answers { id, method, args } messages by calling
// the matching function and posting back { id, result } or { id, error }.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function serveCalls(methods: Record<string, (...args: any[]) => unknown>): void {
  if (!parentPort) {
    throw new Error('serveCalls must be called inside a worker thread');
  }
  const port = parentPort;
  port.on('message', ({ id, method, args }: WorkerRequest) => {
    try {
      const fn = methods[method];
      if (!fn) throw new Error(`unknown method ${method}`);
      const response: WorkerResponse = { id, result: fn(...args) };
      port.postMessage(response);
    } catch (err) {
      const name = err instanceof Error ? err.name : 'Error';
      const message = err instanceof Error ? err.message : String(err);
      const response: WorkerResponse = { id, error: { name, message } };
      port.postMessage(response);
    }
  });
}
