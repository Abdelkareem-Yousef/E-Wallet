import 'dotenv/config';

function required(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback;
  if (!value) throw new Error(`Missing environment variable ${name}`);
  return value;
}

export const config = {
  env: process.env.NODE_ENV ?? 'development',
  port: Number(process.env.PORT ?? 3000),
  databaseUrl: required('DATABASE_URL', 'postgres://postgres:postgres@localhost:5432/wallet'),
  jwtAccessSecret: required('JWT_ACCESS_SECRET', 'dev-access-secret-change-me'),
  accessTokenTtl: process.env.ACCESS_TOKEN_TTL ?? '15m',
  refreshTokenDays: Number(process.env.REFRESH_TOKEN_DAYS ?? 7),
  maxTransferCents: Number(process.env.MAX_TRANSFER_CENTS ?? 1_000_000), // $10,000
  stripeSecretKey: process.env.STRIPE_SECRET_KEY ?? '',
  stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET ?? '',
  minTopUpCents: Number(process.env.MIN_TOPUP_CENTS ?? 100), // $1; Stripe's own minimum is $0.50
  maxTopUpCents: Number(process.env.MAX_TOPUP_CENTS ?? 500_000), // $5,000
  // Optional: set when running more than one API instance so Socket.IO events reach every instance.
  redisUrl: process.env.REDIS_URL ?? '',
  // Comma-separated list of frontend origins allowed to open sockets; "*" in development.
  corsOrigin: (process.env.CORS_ORIGIN ?? '*').split(',').map((o) => o.trim()),

  // Phase 4: security
  // Transfers of this amount or more need a one-time code (OTP) before money moves. $500 by default.
  otpThresholdCents: Number(process.env.OTP_THRESHOLD_CENTS ?? 50_000),
  otpTtlSeconds: Number(process.env.OTP_TTL_SECONDS ?? 300),
  otpMaxAttempts: Number(process.env.OTP_MAX_ATTEMPTS ?? 5),
  // Turn rate limiting off only for local experiments; tests switch it on where they need it.
  rateLimitEnabled: (process.env.RATE_LIMIT_ENABLED ?? 'true') === 'true',
  // Set to 1 when running behind one reverse proxy/load balancer so req.ip is the real client IP.
  trustProxy: process.env.TRUST_PROXY ? Number(process.env.TRUST_PROXY) : false,

  // Phase 5: operations
  logLevel: process.env.LOG_LEVEL ?? (process.env.NODE_ENV === 'test' ? 'silent' : 'info'),
};

if (config.env === 'production' && config.jwtAccessSecret.startsWith('dev-')) {
  throw new Error('Set a real JWT_ACCESS_SECRET in production');
}
