import crypto from 'crypto';
import { PoolClient } from 'pg';
import { config } from '../../config';
import { withTransaction } from '../../db/pool';
import { bus, DomainEvents, Notification } from '../../events/bus';
import { logger } from '../../logger';
import { badRequest, forbidden, gone, notFound, unprocessable } from '../../utils/errors';
import { audit, RequestContext } from '../audit/audit.service';
import { createNotification } from '../notifications/notification.service';
import { postTransaction } from '../wallet/ledger';
import { getWalletAccount } from '../wallet/wallet.service';
import { claimKey, hashRequest, saveResponse, StoredResponse } from './idempotency';
import { OtpMessage, otpSender } from './otp-sender';

export interface TransferInput {
  recipientEmail: string;
  amount: number; // cents
  note?: string;
}

/** Things to do only after COMMIT: live events and sending an OTP. */
interface AfterCommit {
  notification?: Notification;
  balances?: DomainEvents['balance.updated'][];
  otp?: OtpMessage;
}

interface ServiceResult extends StoredResponse {
  replayed: boolean;
  after?: AfterCommit;
}

/** Runs the after-commit work. Called only once the transaction has committed. */
async function runAfterCommit(after?: AfterCommit) {
  if (!after) return;
  if (after.notification) bus.publish('notification', after.notification);
  for (const b of after.balances ?? []) bus.publish('balance.updated', b);
  if (after.otp) {
    // The challenge is already saved; if sending fails the user can ask for a new one.
    await otpSender().send(after.otp).catch((err) => logger.error({ err }, 'failed to send OTP'));
  }
}

const strip = (r: ServiceResult) => ({ status: r.status, body: r.body, replayed: r.replayed });

async function findRecipient(client: PoolClient, senderId: string, email: string) {
  const { rows } = await client.query('SELECT id, full_name FROM users WHERE email = $1', [email]);
  const recipient = rows[0];
  if (!recipient) throw notFound('Recipient not found');
  if (recipient.id === senderId) throw badRequest('SELF_TRANSFER', 'You cannot send money to yourself');
  return recipient as { id: string; full_name: string };
}

/**
 * Moves the money. Must run inside a transaction: the caller decides when to commit.
 * Shared by normal transfers and OTP-confirmed transfers.
 */
async function executeTransfer(client: PoolClient, senderId: string, input: TransferInput, ctx?: RequestContext) {
  const recipient = await findRecipient(client, senderId, input.recipientEmail);
  const from = await getWalletAccount(senderId, client);
  const to = await getWalletAccount(recipient.id, client);

  const tx = await postTransaction(client, {
    type: 'transfer',
    description: input.note,
    initiatedBy: senderId,
    legs: [
      { accountId: from.id, amount: -input.amount },
      { accountId: to.id, amount: input.amount },
    ],
  });

  const { rows: balances } = await client.query('SELECT id, balance FROM accounts WHERE id = ANY($1::uuid[])', [
    [from.id, to.id],
  ]);
  const senderBalance = balances.find((b) => b.id === from.id).balance;
  const recipientBalance = balances.find((b) => b.id === to.id).balance;

  const { rows: [sender] } = await client.query('SELECT email, full_name FROM users WHERE id = $1', [senderId]);
  // Saved in this transaction, so it exists if and only if the money moved.
  const notification = await createNotification(client, recipient.id, 'transfer.received', {
    transactionId: tx.id,
    amount: input.amount,
    note: input.note ?? null,
    from: { email: sender.email, fullName: sender.full_name },
  });
  await audit(client, {
    userId: senderId,
    action: 'transfer.completed',
    ctx,
    metadata: { transactionId: tx.id, amount: input.amount, recipientId: recipient.id },
  });

  return {
    body: {
      transaction: tx,
      amount: input.amount,
      recipient: { email: input.recipientEmail, fullName: recipient.full_name },
      balance: senderBalance,
    },
    after: {
      notification,
      balances: [
        { userId: senderId, balance: senderBalance, transactionId: tx.id },
        { userId: recipient.id, balance: recipientBalance, transactionId: tx.id },
      ],
    } satisfies AfterCommit,
  };
}

const hashCode = (challengeId: string, code: string) =>
  crypto.createHash('sha256').update(`${challengeId}:${code}`).digest('hex');

/**
 * Starts a transfer, exactly once per Idempotency-Key.
 * - Below the OTP threshold: moves the money now (201).
 * - At or above it: creates a challenge and sends a one-time code (202); the money
 *   moves only after POST /api/transfers/confirm with the right code.
 */
export async function createTransfer(
  senderId: string,
  idempotencyKey: string,
  input: TransferInput,
  ctx?: RequestContext,
) {
  const result = await withTransaction(async (client): Promise<ServiceResult> => {
    const previous = await claimKey(client, senderId, idempotencyKey, hashRequest(input));
    if (previous) return { ...previous, replayed: true };

    if (input.amount >= config.otpThresholdCents) {
      // Check now, so the user isn't sent a code for a transfer that can't succeed.
      // (Not a guarantee: the balance can change before /confirm, where the ledger
      // checks it again under a lock.)
      await findRecipient(client, senderId, input.recipientEmail);
      const wallet = await getWalletAccount(senderId, client);
      if (wallet.balance < input.amount) throw unprocessable('INSUFFICIENT_FUNDS', 'Insufficient balance');
      const challengeId = crypto.randomUUID();
      const code = crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
      const expiresAt = new Date(Date.now() + config.otpTtlSeconds * 1000);

      await client.query(
        `INSERT INTO transfer_challenges (id, user_id, recipient_email, amount, note, code_hash, max_attempts, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [challengeId, senderId, input.recipientEmail, input.amount, input.note ?? null, hashCode(challengeId, code), config.otpMaxAttempts, expiresAt],
      );
      await audit(client, { userId: senderId, action: 'transfer.otp_requested', ctx, metadata: { challengeId, amount: input.amount } });

      const { rows: [sender] } = await client.query('SELECT email FROM users WHERE id = $1', [senderId]);
      const response: StoredResponse = {
        status: 202,
        body: {
          status: 'otp_required',
          challengeId,
          expiresAt,
          message: 'This transfer needs confirmation. Enter the 6-digit code we sent you.',
          // Only outside production, so the flow can be tested without email/SMS.
          ...(config.env !== 'production' ? { devCode: code } : {}),
        },
      };
      // A retry of this request replays the same challenge instead of sending a new code.
      await saveResponse(client, senderId, idempotencyKey, response);
      return {
        ...response,
        replayed: false,
        after: { otp: { userId: senderId, email: sender.email, code, amount: input.amount, recipientEmail: input.recipientEmail, expiresAt } },
      };
    }

    const { body, after } = await executeTransfer(client, senderId, input, ctx);
    const response: StoredResponse = { status: 201, body };
    await saveResponse(client, senderId, idempotencyKey, response);
    return { ...response, replayed: false, after };
  });

  // Only after COMMIT: nobody is notified about a transfer that rolled back,
  // and replays send nothing (the original request already did).
  await runAfterCommit(result.after);
  return strip(result);
}

type ConfirmOutcome =
  | { kind: 'done'; result: ServiceResult }
  | { kind: 'wrong_code'; remaining: number }
  | { kind: 'locked' }
  | { kind: 'expired' };

/**
 * Confirms a large transfer with its one-time code.
 * Wrong attempts are counted and COMMITTED (so they can't be undone by an error),
 * which is why this returns an outcome instead of throwing inside the transaction.
 */
export async function confirmTransfer(userId: string, challengeId: string, code: string, ctx?: RequestContext) {
  const outcome = await withTransaction(async (client): Promise<ConfirmOutcome> => {
    // Lock the challenge: two confirmations at the same moment are handled one at a time.
    const { rows } = await client.query(
      `SELECT * FROM transfer_challenges WHERE id = $1 AND user_id = $2 FOR UPDATE`,
      [challengeId, userId],
    );
    const ch = rows[0];
    if (!ch) throw notFound('Transfer challenge not found');

    const confirmKey = `otp:${challengeId}`;
    if (ch.status === 'confirmed') {
      // Already done (e.g. the response was lost and the app retried): replay the result.
      const previous = await claimKey(client, userId, confirmKey, hashRequest({ challengeId }));
      return { kind: 'done', result: { ...previous!, replayed: true } };
    }
    if (ch.status === 'locked') return { kind: 'locked' };
    if (new Date(ch.expires_at) < new Date()) return { kind: 'expired' };

    // Constant-time comparison: the time taken doesn't reveal how many characters matched.
    const expected = Buffer.from(ch.code_hash, 'hex');
    const actual = Buffer.from(hashCode(challengeId, code), 'hex');
    if (!crypto.timingSafeEqual(expected, actual)) {
      const attempts = ch.attempts + 1;
      const locked = attempts >= ch.max_attempts;
      await client.query('UPDATE transfer_challenges SET attempts = $2, status = $3 WHERE id = $1', [
        challengeId,
        attempts,
        locked ? 'locked' : 'pending',
      ]);
      await audit(client, {
        userId,
        action: locked ? 'transfer.otp_locked' : 'transfer.otp_failed',
        ctx,
        metadata: { challengeId, attempts },
      });
      return locked ? { kind: 'locked' } : { kind: 'wrong_code', remaining: ch.max_attempts - attempts };
    }

    // Right code: move the money, in this same transaction.
    const input: TransferInput = { recipientEmail: ch.recipient_email, amount: Number(ch.amount), note: ch.note ?? undefined };
    await claimKey(client, userId, confirmKey, hashRequest({ challengeId }));
    const { body, after } = await executeTransfer(client, userId, input, ctx);
    await client.query(
      `UPDATE transfer_challenges SET status = 'confirmed', transaction_id = $2, confirmed_at = now() WHERE id = $1`,
      [challengeId, (body.transaction as { id: string }).id],
    );
    const response: StoredResponse = { status: 201, body };
    await saveResponse(client, userId, confirmKey, response);
    return { kind: 'done', result: { ...response, replayed: false, after } };
  });

  switch (outcome.kind) {
    case 'wrong_code':
      throw badRequest('OTP_INVALID', 'The code is incorrect', { remainingAttempts: outcome.remaining });
    case 'locked':
      throw forbidden('OTP_LOCKED', 'Too many wrong codes. Start the transfer again.');
    case 'expired':
      throw gone('OTP_EXPIRED', 'The code has expired. Start the transfer again.');
    case 'done':
      await runAfterCommit(outcome.result.after);
      return strip(outcome.result);
  }
}
