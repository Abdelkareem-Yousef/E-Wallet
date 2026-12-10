import { Router } from 'express';
import { z } from 'zod';
import { config } from '../../config';
import { requireAuth } from '../../middleware/auth';
import { limits } from '../../middleware/rate-limit';
import { badRequest } from '../../utils/errors';
import { requestContext } from '../audit/audit.service';
import { confirmTransfer, createTransfer } from './transfer.service';

const transferSchema = z.object({
  recipientEmail: z.email().transform((e) => e.toLowerCase()),
  amount: z.number().int().positive().max(config.maxTransferCents),
  note: z.string().trim().max(140).optional(),
});

const confirmSchema = z.object({
  challengeId: z.uuid(),
  code: z.string().regex(/^\d{6}$/, 'The code is 6 digits'),
});

export const transferRouter = Router();
transferRouter.use(requireAuth);

/**
 * Sends money. Small transfers complete immediately (201). Transfers at or above
 * OTP_THRESHOLD_CENTS return 202 with a challengeId and need /confirm.
 */
transferRouter.post('/', limits.transfers, async (req, res) => {
  const key = req.header('Idempotency-Key');
  if (!key || key.length < 8 || key.length > 100) {
    throw badRequest('IDEMPOTENCY_KEY_REQUIRED', 'Send a unique Idempotency-Key header (8-100 chars) with each transfer');
  }
  const input = transferSchema.parse(req.body);
  const result = await createTransfer(req.userId!, key, input, requestContext(req));
  if (result.replayed) res.setHeader('Idempotent-Replayed', 'true');
  res.status(result.status).json(result.body);
});

/** Completes a large transfer with the 6-digit code. Safe to retry. */
transferRouter.post('/confirm', limits.otpConfirm, async (req, res) => {
  const { challengeId, code } = confirmSchema.parse(req.body);
  const result = await confirmTransfer(req.userId!, challengeId, code, requestContext(req));
  if (result.replayed) res.setHeader('Idempotent-Replayed', 'true');
  res.status(result.status).json(result.body);
});
