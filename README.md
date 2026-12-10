# E-Wallet API

![CI](https://github.com/YOUR_GITHUB_USERNAME/e-wallet-api/actions/workflows/ci.yml/badge.svg)
![Node](https://img.shields.io/badge/node-22-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-4169E1?logo=postgresql&logoColor=white)
![License](https://img.shields.io/badge/license-MIT-blue)

A digital wallet backend built with **Node.js, TypeScript, Express, PostgreSQL, Redis, Socket.IO and Stripe**. Users can sign up, add money by card, send money to each other, and get live notifications.

The focus is on **moving money correctly and securely**: a double-entry ledger, idempotent APIs, row-level locking, verified Stripe webhooks, one-time codes for large transfers, rate limiting and an append-only audit log. **63 tests** prove these guarantees, including concurrency tests against a real database.

> 📐 How it works, with diagrams: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · 📖 Interactive API docs: `http://localhost:3000/docs`

## Features

**Money**
- **Double-entry ledger.** Every movement writes balanced debit and credit entries. A deferred Postgres trigger refuses any transaction that doesn't sum to zero, and entries are append-only.
- **Safe concurrent transfers.** Accounts are locked with `SELECT ... FOR UPDATE` in sorted order, preventing double-spending and deadlocks. A `CHECK` constraint stops wallets going negative.
- **Idempotent APIs.** An `Idempotency-Key` saved in the same transaction as the transfer: retries replay the original response and never charge twice.
- **Stripe card top-ups.** Credited only when a signature-verified webhook confirms payment. Duplicate or concurrent webhooks credit once, and the paid amount is checked.

**Security**
- **OTP for large transfers.** Transfers of $500 or more need a 6-digit code. It's stored hashed, compared in constant time, expires after 5 minutes, and locks after 5 wrong attempts.
- **Rate limiting with Redis.** Login (brute force), registration, transfers, OTP confirmation and top-ups, shared across all API instances, with `429` + `Retry-After`.
- **Audit log.** Logins, failed logins, transfers, OTP attempts, top-ups and rate-limit hits, append-only, with IP and user agent. Users see their own activity.
- **JWT auth with refresh-token rotation.** Tokens are stored hashed, and reusing an old refresh token revokes every session.

**Real-time and operations**
- **Socket.IO notifications** for money received and top-up results, saved in the same transaction and pushed only after commit. The Redis adapter supports multiple instances.
- **OpenAPI docs** with Swagger UI at `/docs`.
- **Structured JSON logs** (pino) with a request id on every response, and secrets redacted.
- **Health checks:** `/health` (liveness) and `/health/ready` (database + Redis).
- **CI** with GitHub Actions: type-check, the full test suite against real PostgreSQL and Redis, the build, and the Docker image.

## Tech stack

| Layer | Technology |
|---|---|
| Runtime | Node.js 22, TypeScript |
| API | Express 5, Zod validation, Helmet |
| Database | PostgreSQL 16 (raw SQL with `pg`, migrations, triggers) |
| Cache / coordination | Redis 7 (rate limits, Socket.IO adapter) |
| Real-time | Socket.IO |
| Payments | Stripe (PaymentIntents + webhooks) |
| Observability | pino, pino-http, health checks |
| Docs | OpenAPI 3 + Swagger UI |
| Testing / CI | Vitest, Supertest, GitHub Actions |
| Deployment | Docker, Docker Compose |

## Quick start

**With Docker** (API + PostgreSQL + Redis):
```bash
docker compose up --build
```
Then open `http://localhost:3000/docs`.

**Locally** (needs PostgreSQL 16; Redis is optional):
```bash
cp .env.example .env      # set your Postgres password in DATABASE_URL
npm install
npm run dev
```

**Tests** (a disposable `wallet_test` database is created on every run):
```bash
npm test
# also run the Redis tests:
TEST_REDIS_URL=redis://localhost:6379 npm test
```

**Postman:** import `postman/E-Wallet-API.postman_collection.json` and run it top to bottom. Tokens, ids and OTP codes are saved automatically.

## API

All amounts are integers in **cents** (`2550` = $25.50). Authenticated routes need `Authorization: Bearer <accessToken>`. The full reference is at `/docs`.

| Method | Route | Description |
|---|---|---|
| POST | `/api/auth/register` · `/login` · `/refresh` · `/logout` | Accounts and sessions |
| GET | `/api/wallet` | Balance |
| GET | `/api/wallet/transactions?limit&before` | History (cursor pagination) |
| POST | `/api/wallet/topup/test` | Dev-only test money |
| POST | `/api/transfers` | Send money (`Idempotency-Key`). 201, or 202 + `challengeId` if ≥ $500 |
| POST | `/api/transfers/confirm` | Confirm a large transfer with its 6-digit code |
| POST / GET | `/api/topups`, `/api/topups/:id` | Card top-ups via Stripe |
| POST | `/api/webhooks/stripe` | Stripe only; signature-verified |
| GET / POST | `/api/notifications`, `/api/notifications/read` | Saved notifications |
| GET | `/api/activity` | My security activity (audit log) |
| GET | `/health`, `/health/ready` | Liveness / readiness |

Errors always look like `{ "error": { "code": "INSUFFICIENT_FUNDS", "message": "..." } }`, and every response has an `X-Request-Id` header.

### A large transfer, end to end
```bash
# 1. Start it: amounts ≥ $500 return 202 and a challenge
curl -X POST localhost:3000/api/transfers -H "Authorization: Bearer $TOKEN" \
  -H "Idempotency-Key: $(uuidgen)" -H "Content-Type: application/json" \
  -d '{"recipientEmail":"bob@example.com","amount":60000,"note":"Rent"}'
# → 202 {"status":"otp_required","challengeId":"…","devCode":"123456"}  (devCode only outside production)

# 2. Confirm it with the code
curl -X POST localhost:3000/api/transfers/confirm -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" -d '{"challengeId":"…","code":"123456"}'
# → 201 Created
```

### Real-time events
```js
const socket = io('http://localhost:3000', { auth: { token: accessToken } });
socket.on('notification', (n) => {});        // transfer.received, topup.succeeded, topup.failed
socket.on('balance.updated', ({ balance }) => {});
socket.on('session.expired', () => {});      // refresh the token and reconnect
```
Try it from a terminal: `npm run listen -- <accessToken>`.

### Card top-ups with Stripe test mode
1. Put your `sk_test_...` key in `.env` as `STRIPE_SECRET_KEY`.
2. Run `stripe listen --forward-to localhost:3000/api/webhooks/stripe` and copy the printed `whsec_...` into `STRIPE_WEBHOOK_SECRET`.
3. `POST /api/topups` with `{"amount":2500}`, then pay it:
   `stripe payment_intents confirm pi_XXX -d payment_method=pm_card_visa -d return_url=https://example.com`
4. `GET /api/topups/:id` shows `succeeded`, and the balance goes up.

## What the tests prove

- 100 simultaneous $1.50 transfers from a $100 wallet: exactly 66 succeed, and the balance never goes negative.
- 50 opposite-direction transfers at once: no deadlocks.
- 10 identical requests with one idempotency key, or 10 confirmations of one OTP: charged once.
- Stripe webhooks: fake or tampered requests are rejected, duplicates credit once, and wrong amounts are never credited.
- OTP: wrong codes are counted and lock the challenge after 5; expired codes are rejected; other users can't confirm.
- Rate limits block the 6th login attempt, per email, and work through Redis across instances.
- The audit log records logins and transfers and can't be edited.
- After every scenario, all ledger entries sum to zero and every cached balance equals its entries.

## Project structure

```
src/
  app.ts, server.ts, config.ts, logger.ts, health.ts
  db/            pool.ts (withTransaction), migrate.ts
  middleware/    auth.ts, rate-limit.ts, error.ts
  modules/
    wallet/      ledger.ts (the only code that moves money), wallet.service.ts, wallet.routes.ts
    transfers/   transfer.service.ts, idempotency.ts, otp-sender.ts, transfer.routes.ts
    topups/      topup.service.ts, payment-provider.ts, webhook.routes.ts, topup.routes.ts
    notifications/, audit/, auth/
  events/bus.ts  realtime/socket.ts  docs/openapi.ts  infra/redis.ts
migrations/      001_init → 004_security (SQL, applied automatically on start)
tests/           auth, transfers, topups, realtime, security
docs/            ARCHITECTURE.md
postman/         Postman collection
```

## Roadmap

- [x] Phase 1: auth, double-entry ledger, transfers, idempotency, concurrency tests
- [x] Phase 2: Stripe top-ups via verified webhooks
- [x] Phase 3: Socket.IO real-time notifications with a Redis adapter
- [x] Phase 4: OTP for large transfers, Redis rate limiting, audit log
- [x] Phase 5: OpenAPI docs, CI, structured logging, health checks
- [ ] Ideas: refunds as reversing entries, multi-currency wallets, email/SMS OTP delivery, admin audit view

## License

MIT © Abdelkarem Yousef
