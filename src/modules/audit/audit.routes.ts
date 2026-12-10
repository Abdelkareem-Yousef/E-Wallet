import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../../middleware/auth';
import { listActivity } from './audit.service';

export const activityRouter = Router();
activityRouter.use(requireAuth);

/** The logged-in user's security activity: logins, failed logins, transfers, OTP attempts. */
activityRouter.get('/', async (req, res) => {
  const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(100).default(20) }).parse(req.query);
  res.json({ data: await listActivity(req.userId!, limit) });
});
