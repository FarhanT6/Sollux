import { randomUUID } from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';

// Prisma error codes worth translating into something the caller can act on.
// Everything else stays a 500 — an unrecognised database fault is a server
// problem, not a bad request.
const PRISMA_STATUS: Record<string, { status: number; error: string }> = {
  P2025: { status: 404, error: 'Not found' },
  P2001: { status: 404, error: 'Not found' },
  P2002: { status: 409, error: 'Already exists' },
  P2003: { status: 409, error: 'Referenced record is still in use' },
  P2024: { status: 503, error: 'Database is busy — connection pool timed out. Try again.' },
  P1001: { status: 503, error: 'Cannot reach the database.' },
  P1002: { status: 503, error: 'Database timed out.' },
  P2021: { status: 500, error: 'A database table is missing — a migration has not been applied.' },
  P2022: { status: 500, error: 'A database column is missing — a migration has not been applied.' },
};

/**
 * Redis is unavailable or refusing commands.
 *
 * Reported separately from a generic 500 because the distinction matters to
 * the caller: the write itself usually succeeded and only the queued follow-up
 * work is lost, so retrying the whole request can duplicate what it created.
 */
function isRedisOutage(message: string): boolean {
  return /max requests limit|ECONNREFUSED.*6379|Connection is closed|Stream isn't writeable|NOAUTH|WRONGPASS|Redis/i.test(message);
}

export function errorHandler(
  err: Error,
  req: Request,
  res: Response,
  next: NextFunction
) {
  if (res.headersSent) return next(err);
  const code = (err as any).code;
  const development = process.env.NODE_ENV === 'development';
  const requestId = randomUUID();
  res.setHeader('X-Error-Id', requestId);
  const dbCode = typeof code === 'string' && /^P\d{4}$/.test(code) ? code : undefined;
  // Route templates only. URLs and exception messages can contain private data.
  console.error('[API]', { requestId, method: req.method, route: req.route?.path, dbCode });
  if (development) console.error(err.stack);

  if (err.name === 'ZodError') {
    return res.status(400).json({ error: 'Validation error', details: (err as any).issues ?? [] });
  }

  if ((err as any).type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON body' });
  }

  // Routes can throw with an explicit status (see assertOwnership in legal.ts).
  const explicit = (err as any).status;
  if (Number.isInteger(explicit) && explicit >= 400 && explicit < 600) {
    return res.status(explicit).json({ error: explicit >= 500 && !development ? 'Internal server error' : err.message });
  }

  // findFirstOrThrow / findUniqueOrThrow throw "NotFoundError" (P2025), not
  // a PrismaClient* error, so a missing record answered 500 instead of 404.
  if (err.name?.startsWith('PrismaClient') || err.name === 'NotFoundError') {
    const mapped = dbCode && PRISMA_STATUS[dbCode];
    if (mapped) return res.status(mapped.status).json({ error: mapped.error, code: dbCode });
    return res.status(500).json({
      error: 'Database error', code: dbCode ?? null,
      ...(development ? { message: err.message } : {}),
    });
  }

  if (isRedisOutage(err.message)) {
    return res.status(503).json({
      error: 'Background job queue is unavailable — the change may have saved, but syncing is paused.',
    });
  }

  return res.status(500).json({
    error: 'Internal server error',
    message: process.env.NODE_ENV === 'development' ? err.message : 'Something went wrong',
  });
}
