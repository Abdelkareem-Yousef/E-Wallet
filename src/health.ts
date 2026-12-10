import { Router } from 'express';
import { config } from './config';
import { pool } from './db/pool';
import { getRedis } from './infra/redis';

export const healthRouter = Router();

/** Liveness: the process is running. Cheap, never touches dependencies. */
healthRouter.get('/', (_req, res) => {
  res.json({ status: 'ok' });
});

/**
 * Readiness: can this instance serve traffic right now? Checks the database and,
 * if configured, Redis. A load balancer or Docker uses this to stop sending
 * requests to an instance whose database connection is broken.
 */
healthRouter.get('/ready', async (_req, res) => {
  const checks: Record<string, 'ok' | 'error' | 'skipped'> = { database: 'error', redis: 'skipped' };

  try {
    await pool.query('SELECT 1');
    checks.database = 'ok';
  } catch {
    // reported below
  }

  if (config.redisUrl) {
    try {
      const redis = await getRedis();
      await redis!.ping();
      checks.redis = 'ok';
    } catch {
      checks.redis = 'error';
    }
  }

  const ready = !Object.values(checks).includes('error');
  res.status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'not_ready', checks });
});
