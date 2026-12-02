import type { Request, Response, NextFunction, RequestHandler } from 'express';

export interface LoggerOptions {
  enabled?: boolean;
}

// Logs HTTP method, path, response status code, and latency after completion.
// Request bodies and Cookie headers are intentionally omitted so credentials and
// session tokens never appear in server logs.
export function httpLogger(options: LoggerOptions = {}): RequestHandler {
  const enabled = options.enabled ?? true;
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!enabled) {
      next();
      return;
    }
    const startNs = process.hrtime.bigint();
    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - startNs) / 1e6;
      console.log(`${req.method} ${req.originalUrl} -> ${res.statusCode} (${durationMs.toFixed(1)} ms)`);
    });
    next();
  };
}
