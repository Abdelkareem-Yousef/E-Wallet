# Architecture

This document explains how the e-wallet works and why it's built this way. GitHub renders the diagrams below automatically.

- [System overview](#system-overview)
- [Life of a transfer](#life-of-a-transfer)
- [Large transfers with OTP](#large-transfers-with-otp)
- [Card top-ups with Stripe](#card-top-ups-with-stripe)
- [Real-time notifications](#real-time-notifications)
- [Data model](#data-model)
- [Failure modes and how they're handled](#failure-modes-and-how-theyre-handled)
- [Design decisions and trade-offs](#design-decisions-and-trade-offs)

## System overview

```mermaid
flowchart LR
    Client[Client app<br/>web, mobile, Postman]
    Stripe[Stripe]
    subgraph API[Express API]
        direction TB
        MW[Middleware<br/>helmet, logging, auth, rate limits]
        Routes[Routes<br/>validate input with Zod]
        Services[Services<br/>business rules]
        Ledger[ledger.ts<br/>the only code that moves money]
        Bus[Event bus]
        RT[Socket.IO]
        MW --> Routes --> Services --> Ledger
        Services -- after COMMIT --> Bus --> RT
    end
    PG[(PostgreSQL<br/>ledger, keys, audit)]
    Redis[(Redis<br/>rate limits, socket fan-out)]

    Client -- HTTPS + JWT --> MW
    Stripe -- signed webhook --> MW
    Services --> PG
    Ledger --> PG
    MW --> Redis
    RT --> Redis
    RT -- live events --> Client
```

**Layers.** Routes only validate and call services. Services hold the business rules and run inside a database transaction. `ledger.ts` is the only code that changes balances. Socket.IO is told about things only after they're committed, so notifications can never affect money.

## Life of a transfer

```mermaid
sequenceDiagram
    autonumber
    participant A as Alice's app
    participant R as transfer.routes
    participant S as transfer.service
    participant L as ledger.ts
    participant DB as PostgreSQL
    participant B as Bus / Socket.IO

    A->>R: POST /api/transfers + Idempotency-Key
    R->>R: requireAuth, rate limit, Zod
    R->>S: createTransfer(sender, key, input)
    S->>DB: BEGIN
    S->>DB: INSERT idempotency key (ON CONFLICT DO NOTHING)
    alt key seen before
        S-->>A: replay saved response (no money moves)
    end
    S->>DB: find recipient + both wallets
    S->>L: postTransaction(legs: -1250 Alice, +1250 Bob)
    L->>DB: SELECT ... FOR UPDATE (sorted by id)
    L->>L: check balance while holding the lock
    L->>DB: INSERT transaction + 2 entries, UPDATE balances
    S->>DB: INSERT notification, audit row, saved response
    S->>DB: COMMIT (deferred trigger checks entries sum to 0)
    S->>B: publish notification + balances (only after COMMIT)
    B-->>A: balance.updated
    S-->>A: 201 Created
```

Any error between `BEGIN` and `COMMIT` rolls everything back: the money, the notification, the audit row and the idempotency key, so the client can retry safely.

## Large transfers with OTP

Transfers of `OTP_THRESHOLD_CENTS` ($500 by default) or more need a 6-digit one-time code.

```mermaid
sequenceDiagram
    autonumber
    participant A as Alice's app
    participant S as API
    participant DB as PostgreSQL
    participant O as OtpSender (email/SMS)

    A->>S: POST /api/transfers (amount ≥ threshold) + Idempotency-Key
    S->>DB: save challenge (only a SHA-256 hash of the code), audit otp_requested
    S->>O: send code (after COMMIT)
    S-->>A: 202 { challengeId }
    A->>S: POST /api/transfers/confirm { challengeId, code }
    S->>DB: SELECT challenge FOR UPDATE
    alt wrong code
        S->>DB: attempts + 1 (committed), lock after 5
        S-->>A: 400 OTP_INVALID { remainingAttempts }
    else right code
        S->>DB: run the transfer in the SAME transaction, mark challenge confirmed
        S-->>A: 201 Created
    end
```

- The code is compared with `crypto.timingSafeEqual`, so response time doesn't leak how many digits matched.
- Wrong attempts are **committed** even though the request fails. That's why `confirmTransfer` returns an outcome from the transaction and throws only afterwards.
- Confirming twice is safe: the challenge row is locked, and a confirmed challenge replays the original response.
- In development the code is logged and returned as `devCode`. In production you'd plug an email or SMS provider into the `OtpSender` interface.

## Card top-ups with Stripe

```mermaid
sequenceDiagram
    autonumber
    participant A as App
    participant API as API
    participant ST as Stripe
    participant DB as PostgreSQL

    A->>API: POST /api/topups { amount } + Idempotency-Key
    API->>DB: INSERT topup (pending)
    API->>ST: create PaymentIntent (Stripe idempotency key = topup id)
    API-->>A: 201 { clientSecret }
    A->>ST: card details go straight to Stripe (Stripe.js)
    ST->>API: webhook payment_intent.succeeded (signed)
    API->>API: verify signature on the raw body
    API->>DB: INSERT webhook_events (duplicate event? stop)
    API->>DB: lock topup row, check status and amount
    API->>DB: ledger: external:topups → wallet, status succeeded
    API-->>ST: 200 (any other status → Stripe retries)
```

Card numbers never reach the API. The client can't credit itself, because only a request signed with the webhook secret can.

## Real-time notifications

```mermaid
flowchart LR
    T[transfer / webhook] -- "COMMIT, then bus.publish()" --> Bus[events/bus.ts]
    Bus --> S[realtime/socket.ts]
    S -- "io.to('user:ID')" --> R[(Redis adapter)]
    R --> D1[Bob's phone]
    R --> D2[Bob's laptop]
```

- Sockets authenticate with the JWT during the handshake and join the room `user:<id>`. They're disconnected when the token expires.
- Notifications are saved in the same transaction as the money, so users who were offline fetch them with `GET /api/notifications`.
- The Redis adapter delivers an event to the right socket even when it's connected to a different API instance.

## Data model

```mermaid
erDiagram
    USERS ||--o{ ACCOUNTS : owns
    USERS ||--o{ REFRESH_TOKENS : has
    USERS ||--o{ NOTIFICATIONS : receives
    USERS ||--o{ IDEMPOTENCY_KEYS : sends
    USERS ||--o{ TOPUPS : starts
    USERS ||--o{ TRANSFER_CHALLENGES : confirms
    USERS ||--o{ AUDIT_LOGS : "acts in"
    TRANSACTIONS ||--|{ ENTRIES : "has 2 or more"
    ACCOUNTS ||--o{ ENTRIES : "changed by"
    TOPUPS |o--o| TRANSACTIONS : "credited by"
    TRANSFER_CHALLENGES |o--o| TRANSACTIONS : "completed by"

    ACCOUNTS {
        uuid id PK
        uuid user_id FK
        text type "wallet or system"
        bigint balance "cents, cached"
    }
    TRANSACTIONS {
        uuid id PK
        text type "transfer or topup"
        text description
    }
    ENTRIES {
        bigint id PK
        uuid transaction_id FK
        uuid account_id FK
        bigint amount "negative = out"
        bigint balance_after
    }
```

| Table | Purpose | Key rule |
|---|---|---|
| `accounts` | Wallets and system accounts | `CHECK (type <> 'wallet' OR balance >= 0)` |
| `transactions` | One row per money movement | |
| `entries` | Double-entry lines | Deferred trigger: entries of a transaction sum to 0; immutable |
| `idempotency_keys` | Saved responses per `(user, key)` | Primary key `(user_id, key)` |
| `topups` | Card payment attempts | `transaction_id UNIQUE`: credited at most once |
| `webhook_events` | Stripe events already processed | Primary key = Stripe event id |
| `transfer_challenges` | Large transfers waiting for an OTP | Code stored as a hash; max 5 attempts |
| `notifications` | Saved notifications | Written in the same transaction as the money |
| `audit_logs` | Security activity | Append-only (trigger refuses UPDATE/DELETE) |
| `refresh_tokens` | Login sessions | Only SHA-256 hashes stored; rotation + reuse detection |

## Failure modes and how they're handled

| Problem | Example | Protection |
|---|---|---|
| Double submit | Response lost, app retries | Idempotency key in the same transaction as the transfer |
| Race condition | Two $8 transfers from $10 at once | `SELECT ... FOR UPDATE` + balance check after the lock |
| Deadlock | A→B and B→A at once | Lock accounts in sorted id order |
| Partial failure | Crash after debiting Alice | One transaction: all or nothing |
| Duplicate webhook | Stripe resends the event | `webhook_events` + top-up row lock + status check |
| Notify too early | "You got $20", then rollback | Notification saved in the transaction, pushed after COMMIT |
| Brute force | Guessing passwords or OTP codes | Rate limits (Redis) + 5 attempts per OTP challenge |
| Stolen session | Refresh token copied | Rotation; reuse revokes every session; audit row |
| Silent tampering | Editing history | Ledger entries and audit logs are append-only |
| Buggy code | A future bug skips a check | Database constraints and triggers as a last line of defense |

## Design decisions and trade-offs

**Integers in cents, not decimals.** No floating-point rounding errors (`0.1 + 0.2`).

**PostgreSQL, not MongoDB.** Money needs multi-row transactions, row locks, constraints and triggers.

**Raw SQL with `pg`, not an ORM.** Locking and transaction boundaries are visible in the code, which matters most in the money path.

**Cached balance + immutable entries.** Entries are the source of truth and the audit trail; `accounts.balance` makes reads fast. Both are updated in the same transaction, and the tests check they always match.

**Pessimistic locking (`FOR UPDATE`) over optimistic retries.** Simple and correct under heavy contention on the same account. The cost: transfers on the same account run one at a time.

**Known hot row.** Every top-up locks the `external:topups` system account. At large scale, split it into shards or stop locking system accounts.

**Stripe call inside the database transaction.** Simplifies idempotency (a Stripe failure rolls everything back) at the cost of holding a connection for a few hundred milliseconds.

**In-process event bus, not a message queue.** Simple and enough for this scale. A crash between COMMIT and publish loses only the live push; the notification is already saved. A transactional outbox would close that gap.

**Rate limiter fails open.** If Redis is down, requests are allowed and the error is logged: blocking every login and payment would be worse.

**What a production version would add.** Idempotency key and webhook event clean-up jobs, a real OTP channel (email/SMS), refunds as reversing entries, multi-currency wallets, and an admin view of the audit log.
