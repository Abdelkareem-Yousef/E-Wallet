import { NextFunction, Request, Response } from 'express';
import { config } from '../config';
import { getRedis } from '../infra/redis';
import { logger } from '../logger';
import { auditInBackground, requestContext } from '../modules/audit/audit.service';
import { tooManyRequests } from '../utils/errors';

interface HitResult {
  count: number; // requests in the current window, including this one
  resetMs: number; // milliseconds until the window resets
}

interface Store {
  hit(key: string, windowMs: number): Promise<HitResult>;
}

/**
 * Fixed-window counter in Redis. The Lua script runs atomically inside Redis,
 * so two servers counting at the same moment can't both read "4" and both allow
 * the 5th request (the same race condition as double spending, solved the same way:
 * do the read and the write as one step).
 */
const HIT_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
return { count, redis.call('PTTL', KEYS[1]) }`;

const redisStore: Store = {
  async hit(key, windowMs) {
    const redis = await getRedis();
    const [count, ttl] = (await redis!.eval(HIT_SCRIPT, { keys: [key], arguments: [String(windowMs)] })) as [number, number];
    return { count, resetMs: ttl > 0 ? ttl : windowMs };
  },
};

/** In-memory fallback for a single instance (local dev, tests) when Redis isn't configured. */
const memory = new Map<string, { count: number; resetAt: number }>();
const memoryStore: Store = {
  async hit(key, windowMs) {
    const now = Date.now();
    const entry = memory.get(key);
    if (!entry || entry.resetAt <= now) {
      memory.set(key, { count: 1, resetAt: now + windowMs });
      if (memory.size > 10_000) {
        for (const [k, v] of memory) if (v.resetAt <= now) memory.delete(k);
      }
      return { count: 1, resetMs: windowMs };
    }
    entry.count += 1;
    return { count: entry.count, resetMs: entry.resetAt - now };
  },
};

/** Test helper: forget all in-memory counters. */
export const resetMemoryRateLimits = () => memory.clear();

export interface RateLimitOptions {
  /** Short name used in the key and logs, e.g. "login". */
  name: string;
  windowMs: number;
  max: number;
  /** What to count by: IP, user id, IP + email... */
  key: (req: Request) => string;
}

/**
 * Express middleware: allows `max` requests per `windowMs` per key, then answers
 * 429 with a Retry-After header. Uses Redis when REDIS_URL is set, so the limit is
 * shared across all API instances; otherwise counts in memory.
 *
 * If Redis is down, it fails open (allows the request and logs the error): for a
 * wallet, refusing every login and payment because the rate limiter is broken is
 * worse than briefly not limiting.
 */
export function rateLimit(opts: RateLimitOptions) {
  return async (req: Request, res: Response, next: NextFunction) => {
    if (!config.rateLimitEnabled) return next();

    const key = `rl:${opts.name}:${opts.key(req)}`;
    let result: HitResult;
    try {
      result = await (config.redisUrl ? redisStore : memoryStore).hit(key, opts.windowMs);
    } catch (err) {
      logger.error({ err, limiter: opts.name }, 'rate limiter unavailable, allowing request');
      return next();
    }

    const remaining = Math.max(opts.max - result.count, 0);
    const resetSeconds = Math.ceil(result.resetMs / 1000);
    res.set({
      'RateLimit-Limit': String(opts.max),
      'RateLimit-Remaining': String(remaining),
      'RateLimit-Reset': String(resetSeconds),
    });

    if (result.count > opts.max) {
      // Record only the first blocked request per window, so a flood doesn't flood the audit log too.
      if (result.count === opts.max + 1) {
        auditInBackground({
          userId: req.userId ?? null,
          action: 'rate_limit.exceeded',
          ctx: requestContext(req),
          metadata: { limiter: opts.name, path: req.originalUrl },
        });
      }
      throw tooManyRequests(resetSeconds);
    }
    next();
  };
}

const MINUTE = 60_000;
const ip = (req: Request) => req.ip ?? 'unknown';
const user = (req: Request) => req.userId ?? ip(req);
const loginEmail = (req: Request) =>
  typeof req.body?.email === 'string' ? req.body.email.toLowerCase().slice(0, 200) : '';

/** The limits used across the API, in one place. */
export const limits = {
  // Brute-force protection: 5 password attempts per email per IP every 15 minutes.
  login: rateLimit({ name: 'login', windowMs: 15 * MINUTE, max: 5, key: (r) => `${ip(r)}:${loginEmail(r)}` }),
  register: rateLimit({ name: 'register', windowMs: 60 * MINUTE, max: 10, key: ip }),
  refresh: rateLimit({ name: 'refresh', windowMs: 15 * MINUTE, max: 30, key: ip }),
  transfers: rateLimit({ name: 'transfers', windowMs: MINUTE, max: 30, key: user }),
  // OTP guessing protection on top of the 5 attempts per challenge.
  otpConfirm: rateLimit({ name: 'otp-confirm', windowMs: 15 * MINUTE, max: 10, key: user }),
  topups: rateLimit({ name: 'topups', windowMs: MINUTE, max: 10, key: user }),
};
