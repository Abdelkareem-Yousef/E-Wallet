import { Router } from 'express';
import { z } from 'zod';
import { limits } from '../../middleware/rate-limit';
import { requestContext } from '../audit/audit.service';
import * as auth from './auth.service';

const registerSchema = z.object({
  email: z.email().transform((e) => e.toLowerCase()),
  fullName: z.string().trim().min(2).max(100),
  password: z.string().min(8).max(72), // bcrypt only uses the first 72 bytes
});
const loginSchema = z.object({
  email: z.email().transform((e) => e.toLowerCase()),
  password: z.string().min(1),
});
const refreshSchema = z.object({ refreshToken: z.string().min(1) });

export const authRouter = Router();

authRouter.post('/register', limits.register, async (req, res) => {
  res.status(201).json(await auth.register(registerSchema.parse(req.body), requestContext(req)));
});

authRouter.post('/login', limits.login, async (req, res) => {
  const { email, password } = loginSchema.parse(req.body);
  res.json(await auth.login(email, password, requestContext(req)));
});

authRouter.post('/refresh', limits.refresh, async (req, res) => {
  res.json(await auth.refresh(refreshSchema.parse(req.body).refreshToken, requestContext(req)));
});

authRouter.post('/logout', async (req, res) => {
  await auth.logout(refreshSchema.parse(req.body).refreshToken, requestContext(req));
  res.status(204).end();
});
