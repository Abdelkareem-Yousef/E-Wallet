import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../../middleware/auth';
import * as notifications from './notification.service';

export const notificationRouter = Router();
notificationRouter.use(requireAuth);

const listQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  before: z.coerce.number().int().positive().optional(),
  unread: z.enum(['true', 'false']).default('false'),
});

notificationRouter.get('/', async (req, res) => {
  const q = listQuery.parse(req.query);
  const [page, unread] = await Promise.all([
    notifications.listNotifications(req.userId!, { limit: q.limit, before: q.before, unreadOnly: q.unread === 'true' }),
    notifications.unreadCount(req.userId!),
  ]);
  res.json({ ...page, unreadCount: unread });
});

const readSchema = z.object({ ids: z.array(z.number().int().positive()).min(1).max(100).optional() });

/** Body `{ ids: [1, 2] }` marks those as read; an empty body marks all as read. */
notificationRouter.post('/read', async (req, res) => {
  const { ids } = readSchema.parse(req.body ?? {});
  const updated = await notifications.markRead(req.userId!, ids);
  res.json({ updated, unreadCount: await notifications.unreadCount(req.userId!) });
});
