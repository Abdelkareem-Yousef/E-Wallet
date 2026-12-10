import pino from 'pino';
import { config } from './config';

/**
 * Structured JSON logger. Every line is one JSON object, so log tools (Datadog,
 * CloudWatch, Grafana Loki) can search and filter by field, e.g. requestId or userId.
 * Secrets are redacted so tokens never end up in log files.
 */
export const logger = pino({
  level: config.logLevel,
  base: { service: 'e-wallet-api' },
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'req.headers["stripe-signature"]',
      'req.headers["idempotency-key"]',
    ],
    censor: '[redacted]',
  },
});
