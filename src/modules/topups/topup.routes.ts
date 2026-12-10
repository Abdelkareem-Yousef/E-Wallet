import { Router } from 'express';
import { z } from 'zod';
import { config } from '../../config';
import { requireAuth } from '../../middleware/auth';
import { limits } from '../../middleware/rate-limit';
import { badRequest } from '../../utils/errors';
import { requestContext } from '../audit/audit.service';
import * as topups from './topup.service';

export const topupRouter = Router();
topupRouter.use(requireAuth);

const createSchema = z.object({
  amount: z.number().int().min(config.minTopUpCents).max(config.maxTopUpCents),
});

/** Starts a card top-up. Returns a clientSecret for Stripe.js; the wallet is credited by the webhook. */
topupRouter.post('/', limits.topups, async (req, res) => {
  const key = req.header('Idempotency-Key');
  if (!key || key.length < 8 || key.length > 100) {
    throw badRequest('IDEMPOTENCY_KEY_REQUIRED', 'Send a unique Idempotency-Key header (8-100 chars)');
  }
  const { amount } = createSchema.parse(req.body);
  const result = await topups.createTopUp(req.userId!, key, amount, requestContext(req));
  if (result.replayed) res.setHeader('Idempotent-Replayed', 'true');
  res.status(result.status).json(result.body);
});

topupRouter.get('/', async (req, res) => {
  const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(100).default(20) }).parse(req.query);
  res.json({ data: await topups.listTopUps(req.userId!, limit) });
});

topupRouter.get('/:id', async (req, res) => {
  const id = z.uuid().safeParse(req.params.id);
  if (!id.success) throw badRequest('INVALID_ID', 'Invalid top-up id');
  res.json(await topups.getTopUp(req.userId!, id.data));
});
