import http from 'http';
import { createApp } from './app';
import { config } from './config';
import { migrate } from './db/migrate';
import { pool } from './db/pool';
import { closeRedis } from './infra/redis';
import { logger } from './logger';
import { attachRealtime } from './realtime/socket';

async function main() {
  await migrate();
  const server = http.createServer(createApp());
  const realtime = await attachRealtime(server);

  server.listen(config.port, () => {
    logger.info(
      { port: config.port, redis: Boolean(config.redisUrl), docs: `http://localhost:${config.port}/docs` },
      'e-wallet API listening',
    );
  });

  // Graceful shutdown: stop accepting work, close sockets and connections, then exit.
  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'shutting down');
    await realtime.close(); // also closes the HTTP server
    await closeRedis();
    await pool.end();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  logger.fatal({ err }, 'failed to start');
  process.exit(1);
});
