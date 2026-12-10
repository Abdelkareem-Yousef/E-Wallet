import { Router } from 'express';
import { z } from 'zod';
import { config } from '../../config';
import { requireAuth } from '../../middleware/auth';
import { notFound } from '../../utils/errors';
import * as wallet from './wallet.service';

export const walletRouter = Router();
walletRouter.use(requireAuth);

walletRouter.get('/', async (req, res) => {
  res.json(await wallet.getWalletAccount(req.userId!));
});

const historyQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  before: z.coerce.number().int().positive().optional(),
});

walletRouter.get('/transactions', async (req, res) => {
  const { limit, before } = historyQuery.parse(req.query);
  res.json(await wallet.listTransactions(req.userId!, limit, before));
});

const topUpSchema = z.object({ amount: z.number().int().positive().max(config.maxTransferCents) });

// Test-only endpoint; hidden in production. Replaced by Stripe in phase 2.
walletRouter.post('/topup/test', async (req, res) => {
  if (config.env === 'production') throw notFound('Not found');
  const { amount } = topUpSchema.parse(req.body);
  res.status(201).json(await wallet.devTopUp(req.userId!, amount));
});
