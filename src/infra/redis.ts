import { createClient } from 'redis';
import { config } from '../config';
import { logger } from '../logger';

const makeClient = (url: string) => createClient({ url });
type RedisClient = ReturnType<typeof makeClient>;

let client: RedisClient | null = null;
let connecting: Promise<RedisClient> | null = null;

/**
 * Shared Redis client for rate limiting and health checks, created on first use.
 * Returns null when REDIS_URL isn't set, so the app also runs without Redis.
 * (Socket.IO's adapter opens its own pub/sub connections in realtime/socket.ts.)
 */
export async function getRedis(): Promise<RedisClient | null> {
  if (!config.redisUrl) return null;
  if (client?.isReady) return client;
  if (!connecting) {
    const c = makeClient(config.redisUrl);
    c.on('error', (err) => logger.error({ err }, 'redis error'));
    connecting = c
      .connect()
      .then(() => {
        client = c;
        return c;
      })
      .finally(() => {
        connecting = null;
      });
  }
  return connecting;
}

export async function closeRedis() {
  if (client) await client.quit().catch(() => {});
  client = null;
}
