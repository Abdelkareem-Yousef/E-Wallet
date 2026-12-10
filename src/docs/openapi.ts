/**
 * OpenAPI 3 description of the API, served as JSON at /openapi.json and as
 * interactive Swagger UI at /docs. A test validates it against the OpenAPI schema.
 */
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema: object) => ({ 'application/json': { schema } });
const error = (description: string) => ({ description, content: json(ref('Error')) });
const auth = [{ bearerAuth: [] }];

const idempotencyHeader = {
  name: 'Idempotency-Key',
  in: 'header',
  required: true,
  description: 'Unique per user action (8-100 chars). Reuse it on retries: the request runs at most once.',
  schema: { type: 'string', minLength: 8, maxLength: 100 },
};

const common = {
  '400': error('Validation error'),
  '401': error('Missing or invalid access token'),
  '429': error('Rate limit exceeded (see Retry-After header)'),
};

export const openApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'E-Wallet API',
    version: '1.0.0',
    description:
      'Digital wallet backend with a double-entry ledger, idempotent transfers, row-level locking, ' +
      'Stripe card top-ups, OTP confirmation for large transfers, rate limiting, an audit log and ' +
      'Socket.IO real-time notifications. All amounts are integers in cents (2550 = $25.50).',
  },
  servers: [{ url: '/' }],
  tags: [
    { name: 'Health' },
    { name: 'Auth' },
    { name: 'Wallet' },
    { name: 'Transfers' },
    { name: 'Top-ups' },
    { name: 'Notifications' },
    { name: 'Activity' },
  ],
  components: {
    securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
    schemas: {
      Error: {
        type: 'object',
        required: ['error'],
        properties: {
          error: {
            type: 'object',
            required: ['code', 'message'],
            properties: { code: { type: 'string', example: 'INSUFFICIENT_FUNDS' }, message: { type: 'string' } },
            additionalProperties: true,
          },
        },
      },
      User: {
        type: 'object',
        properties: { id: { type: 'string', format: 'uuid' }, email: { type: 'string' }, fullName: { type: 'string' } },
      },
      AuthResponse: {
        type: 'object',
        properties: { user: ref('User'), accessToken: { type: 'string' }, refreshToken: { type: 'string' } },
      },
      Tokens: { type: 'object', properties: { accessToken: { type: 'string' }, refreshToken: { type: 'string' } } },
      Wallet: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          currency: { type: 'string', example: 'USD' },
          balance: { type: 'integer', example: 3750 },
          createdAt: { type: 'string', format: 'date-time' },
        },
      },
      Transaction: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          type: { type: 'string', enum: ['transfer', 'topup'] },
          status: { type: 'string' },
          description: { type: 'string', nullable: true },
          createdAt: { type: 'string', format: 'date-time' },
        },
      },
      HistoryItem: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          type: { type: 'string', enum: ['transfer', 'topup'] },
          description: { type: 'string', nullable: true },
          amount: { type: 'integer', example: -1250 },
          direction: { type: 'string', enum: ['debit', 'credit'] },
          balanceAfter: { type: 'integer' },
          counterpartyEmail: { type: 'string', nullable: true },
          counterpartyName: { type: 'string', nullable: true },
          createdAt: { type: 'string', format: 'date-time' },
        },
      },
      TransferRequest: {
        type: 'object',
        required: ['recipientEmail', 'amount'],
        properties: {
          recipientEmail: { type: 'string', format: 'email' },
          amount: { type: 'integer', minimum: 1, maximum: 1000000, example: 1250 },
          note: { type: 'string', maxLength: 140, example: 'Lunch' },
        },
      },
      TransferResult: {
        type: 'object',
        properties: {
          transaction: ref('Transaction'),
          amount: { type: 'integer' },
          recipient: { type: 'object', properties: { email: { type: 'string' }, fullName: { type: 'string' } } },
          balance: { type: 'integer', description: "Sender's new balance" },
        },
      },
      OtpChallenge: {
        type: 'object',
        properties: {
          status: { type: 'string', example: 'otp_required' },
          challengeId: { type: 'string', format: 'uuid' },
          expiresAt: { type: 'string', format: 'date-time' },
          message: { type: 'string' },
          devCode: { type: 'string', description: 'Only outside production, for testing' },
        },
      },
      TopUp: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          amount: { type: 'integer' },
          currency: { type: 'string' },
          status: { type: 'string', enum: ['pending', 'succeeded', 'failed'] },
          failureReason: { type: 'string', nullable: true },
          transactionId: { type: 'string', format: 'uuid', nullable: true },
          clientSecret: { type: 'string', description: 'Only when the top-up is created; for Stripe.js' },
          createdAt: { type: 'string', format: 'date-time' },
        },
      },
      Notification: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          type: { type: 'string', enum: ['transfer.received', 'topup.succeeded', 'topup.failed'] },
          data: { type: 'object', additionalProperties: true },
          readAt: { type: 'string', format: 'date-time', nullable: true },
          createdAt: { type: 'string', format: 'date-time' },
        },
      },
      ActivityItem: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          action: { type: 'string', example: 'auth.login_failed' },
          ip: { type: 'string', nullable: true },
          userAgent: { type: 'string', nullable: true },
          metadata: { type: 'object', additionalProperties: true },
          createdAt: { type: 'string', format: 'date-time' },
        },
      },
    },
  },
  paths: {
    '/health': {
      get: { tags: ['Health'], summary: 'Liveness check', responses: { '200': { description: 'Process is running' } } },
    },
    '/health/ready': {
      get: {
        tags: ['Health'],
        summary: 'Readiness check (database and Redis)',
        responses: { '200': { description: 'Ready' }, '503': { description: 'A dependency is down' } },
      },
    },
    '/api/auth/register': {
      post: {
        tags: ['Auth'],
        summary: 'Create an account (and its USD wallet)',
        requestBody: {
          required: true,
          content: json({
            type: 'object',
            required: ['email', 'fullName', 'password'],
            properties: {
              email: { type: 'string', format: 'email' },
              fullName: { type: 'string' },
              password: { type: 'string', minLength: 8 },
            },
          }),
        },
        responses: {
          '201': { description: 'Created', content: json(ref('AuthResponse')) },
          '400': common['400'],
          '409': error('Email already registered'),
          '429': common['429'],
        },
      },
    },
    '/api/auth/login': {
      post: {
        tags: ['Auth'],
        summary: 'Log in (5 attempts per 15 minutes per email and IP)',
        requestBody: {
          required: true,
          content: json({
            type: 'object',
            required: ['email', 'password'],
            properties: { email: { type: 'string', format: 'email' }, password: { type: 'string' } },
          }),
        },
        responses: {
          '200': { description: 'Logged in', content: json(ref('AuthResponse')) },
          '401': error('Wrong email or password'),
          '429': common['429'],
        },
      },
    },
    '/api/auth/refresh': {
      post: {
        tags: ['Auth'],
        summary: 'Rotate the refresh token (reuse of an old one revokes all sessions)',
        requestBody: {
          required: true,
          content: json({ type: 'object', required: ['refreshToken'], properties: { refreshToken: { type: 'string' } } }),
        },
        responses: { '200': { description: 'New token pair', content: json(ref('Tokens')) }, '401': common['401'] },
      },
    },
    '/api/auth/logout': {
      post: {
        tags: ['Auth'],
        summary: 'Revoke a refresh token',
        requestBody: {
          required: true,
          content: json({ type: 'object', required: ['refreshToken'], properties: { refreshToken: { type: 'string' } } }),
        },
        responses: { '204': { description: 'Logged out' } },
      },
    },
    '/api/wallet': {
      get: {
        tags: ['Wallet'],
        summary: 'Current balance',
        security: auth,
        responses: { '200': { description: 'Wallet', content: json(ref('Wallet')) }, '401': common['401'] },
      },
    },
    '/api/wallet/transactions': {
      get: {
        tags: ['Wallet'],
        summary: 'Transaction history, newest first (cursor pagination)',
        security: auth,
        parameters: [
          { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 } },
          { name: 'before', in: 'query', description: 'nextCursor from the previous page', schema: { type: 'integer' } },
        ],
        responses: {
          '200': {
            description: 'A page of history',
            content: json({
              type: 'object',
              properties: { data: { type: 'array', items: ref('HistoryItem') }, nextCursor: { type: 'integer', nullable: true } },
            }),
          },
          '401': common['401'],
        },
      },
    },
    '/api/wallet/topup/test': {
      post: {
        tags: ['Wallet'],
        summary: 'Add test money instantly (disabled in production)',
        security: auth,
        requestBody: {
          required: true,
          content: json({ type: 'object', required: ['amount'], properties: { amount: { type: 'integer', example: 5000 } } }),
        },
        responses: { '201': { description: 'Credited' }, '401': common['401'], '404': error('Not available in production') },
      },
    },
    '/api/transfers': {
      post: {
        tags: ['Transfers'],
        summary: 'Send money to another user',
        description:
          'Below the OTP threshold ($500 by default) the transfer completes immediately (201). ' +
          'At or above it, the API returns 202 with a challengeId and sends a 6-digit code; ' +
          'confirm it with POST /api/transfers/confirm. Retrying with the same Idempotency-Key replays the first response.',
        security: auth,
        parameters: [idempotencyHeader],
        requestBody: { required: true, content: json(ref('TransferRequest')) },
        responses: {
          '201': { description: 'Transfer completed', content: json(ref('TransferResult')) },
          '202': { description: 'OTP required', content: json(ref('OtpChallenge')) },
          ...common,
          '404': error('Recipient not found'),
          '422': error('INSUFFICIENT_FUNDS or IDEMPOTENCY_KEY_REUSED'),
        },
      },
    },
    '/api/transfers/confirm': {
      post: {
        tags: ['Transfers'],
        summary: 'Confirm a large transfer with its one-time code',
        security: auth,
        requestBody: {
          required: true,
          content: json({
            type: 'object',
            required: ['challengeId', 'code'],
            properties: { challengeId: { type: 'string', format: 'uuid' }, code: { type: 'string', example: '123456' } },
          }),
        },
        responses: {
          '201': { description: 'Transfer completed', content: json(ref('TransferResult')) },
          '400': error('OTP_INVALID (includes remainingAttempts) or validation error'),
          '401': common['401'],
          '403': error('OTP_LOCKED after too many wrong codes'),
          '404': error('Challenge not found'),
          '410': error('OTP_EXPIRED'),
          '422': error('INSUFFICIENT_FUNDS'),
          '429': common['429'],
        },
      },
    },
    '/api/topups': {
      post: {
        tags: ['Top-ups'],
        summary: 'Start a card top-up (credited when Stripe confirms via webhook)',
        security: auth,
        parameters: [idempotencyHeader],
        requestBody: {
          required: true,
          content: json({
            type: 'object',
            required: ['amount'],
            properties: { amount: { type: 'integer', minimum: 100, maximum: 500000, example: 2500 } },
          }),
        },
        responses: {
          '201': { description: 'Pending top-up with Stripe clientSecret', content: json(ref('TopUp')) },
          ...common,
          '503': error('STRIPE_NOT_CONFIGURED'),
        },
      },
      get: {
        tags: ['Top-ups'],
        summary: 'My top-ups',
        security: auth,
        parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer', default: 20 } }],
        responses: {
          '200': { description: 'List', content: json({ type: 'object', properties: { data: { type: 'array', items: ref('TopUp') } } }) },
        },
      },
    },
    '/api/topups/{id}': {
      get: {
        tags: ['Top-ups'],
        summary: 'Top-up status',
        security: auth,
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: { '200': { description: 'Top-up', content: json(ref('TopUp')) }, '404': error('Not found') },
      },
    },
    '/api/webhooks/stripe': {
      post: {
        tags: ['Top-ups'],
        summary: 'Stripe webhook (called by Stripe; signature-verified)',
        parameters: [{ name: 'Stripe-Signature', in: 'header', required: true, schema: { type: 'string' } }],
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object' } } } },
        responses: { '200': { description: 'Received' }, '400': error('Invalid signature') },
      },
    },
    '/api/notifications': {
      get: {
        tags: ['Notifications'],
        summary: 'My notifications and unread count',
        security: auth,
        parameters: [
          { name: 'limit', in: 'query', schema: { type: 'integer', default: 20 } },
          { name: 'before', in: 'query', schema: { type: 'integer' } },
          { name: 'unread', in: 'query', schema: { type: 'string', enum: ['true', 'false'] } },
        ],
        responses: {
          '200': {
            description: 'Page',
            content: json({
              type: 'object',
              properties: {
                data: { type: 'array', items: ref('Notification') },
                nextCursor: { type: 'integer', nullable: true },
                unreadCount: { type: 'integer' },
              },
            }),
          },
        },
      },
    },
    '/api/notifications/read': {
      post: {
        tags: ['Notifications'],
        summary: 'Mark notifications as read ({} marks all)',
        security: auth,
        requestBody: {
          content: json({ type: 'object', properties: { ids: { type: 'array', items: { type: 'integer' } } } }),
        },
        responses: { '200': { description: 'Updated count and new unread count' } },
      },
    },
    '/api/activity': {
      get: {
        tags: ['Activity'],
        summary: 'My security activity (logins, failed logins, transfers, OTP attempts)',
        security: auth,
        parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer', default: 20 } }],
        responses: {
          '200': { description: 'Audit entries', content: json({ type: 'object', properties: { data: { type: 'array', items: ref('ActivityItem') } } }) },
        },
      },
    },
  },
};
