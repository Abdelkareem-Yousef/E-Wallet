import crypto from 'crypto';
import express from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import swaggerUi from 'swagger-ui-express';
import { config } from './config';
import { openApiSpec } from './docs/openapi';
import { healthRouter } from './health';
import { logger } from './logger';
import { errorHandler } from './middleware/error';
import { activityRouter } from './modules/audit/audit.routes';
import { authRouter } from './modules/auth/auth.routes';
import { notificationRouter } from './modules/notifications/notification.routes';
import { topupRouter } from './modules/topups/topup.routes';
import { webhookRouter } from './modules/topups/webhook.routes';
import { transferRouter } from './modules/transfers/transfer.routes';
import { walletRouter } from './modules/wallet/wallet.routes';

export function createApp() {
  const app = express();
  // Behind a proxy, use the X-Forwarded-For client IP (for rate limits and audit logs).
  app.set('trust proxy', config.trustProxy);

  // One log line per request, with a request id that's also returned to the client.
  // Quote that id in a bug report and you can find every log line for the request.
  app.use(
    pinoHttp({
      logger,
      genReqId: (req, res) => {
        const incoming = req.headers['x-request-id'];
        const id = typeof incoming === 'string' && incoming.length <= 100 ? incoming : crypto.randomUUID();
        res.setHeader('X-Request-Id', id);
        return id;
      },
      customLogLevel: (_req, res, err) => (err || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info'),
      autoLogging: { ignore: (req) => req.url?.startsWith('/health') ?? false },
    }),
  );

  // Interactive API docs. Mounted before the global helmet() because Swagger UI needs
  // a looser Content-Security-Policy than the JSON API.
  app.get('/openapi.json', (_req, res) => res.json(openApiSpec));
  app.use('/docs', helmet({ contentSecurityPolicy: false }), swaggerUi.serve, swaggerUi.setup(openApiSpec));

  app.use(helmet());
  // Webhooks need the raw request body for signature checks, so they're mounted before the JSON parser.
  app.use('/api/webhooks', webhookRouter);
  app.use(express.json({ limit: '10kb' }));

  app.use('/health', healthRouter);
  app.use('/api/auth', authRouter);
  app.use('/api/wallet', walletRouter);
  app.use('/api/topups', topupRouter);
  app.use('/api/transfers', transferRouter);
  app.use('/api/notifications', notificationRouter);
  app.use('/api/activity', activityRouter);

  app.use((_req, res) => res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Route not found' } }));
  app.use(errorHandler);
  return app;
}
