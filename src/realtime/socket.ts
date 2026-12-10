import { createAdapter } from '@socket.io/redis-adapter';
import { Server as HttpServer } from 'http';
import jwt from 'jsonwebtoken';
import { createClient } from 'redis';
import { Server, Socket } from 'socket.io';
import { config } from '../config';
import { bus } from '../events/bus';
import { logger } from '../logger';
import { unreadCount } from '../modules/notifications/notification.service';

const userRoom = (userId: string) => `user:${userId}`;

export interface Realtime {
  io: Server;
  close: () => Promise<void>;
}

/**
 * Socket.IO server for live wallet events.
 *
 * Client connects with:  io(url, { auth: { token: accessToken } })
 *   or with the header:    Authorization: Bearer <accessToken>  (e.g. from Postman)
 * Server -> client events:
 *   'notification'          a new notification (same shape as GET /api/notifications)
 *   'balance.updated'       { balance, transactionId }
 *   'notifications.unread'  { count }  — sent once on connect
 *   'session.expired'       sent right before the server disconnects an expired token
 */
export async function attachRealtime(httpServer: HttpServer): Promise<Realtime> {
  const io = new Server(httpServer, {
    cors: { origin: config.corsOrigin },
    serveClient: false,
  });

  // With more than one API instance behind a load balancer, a user's socket may be
  // connected to a different instance than the one that processed the transfer.
  // The Redis adapter relays emits between instances so every socket gets the event.
  const redisClients: { quit(): Promise<unknown> }[] = [];
  if (config.redisUrl) {
    const pub = createClient({ url: config.redisUrl });
    const sub = pub.duplicate();
    await Promise.all([pub.connect(), sub.connect()]);
    // The adapter's types lag behind the redis package's; the clients are compatible at runtime.
    io.adapter(createAdapter(pub as never, sub as never));
    redisClients.push(pub, sub);
  }

  // Authenticate during the handshake: no valid token, no connection.
  // Browsers/apps send { auth: { token } }; tools like Postman can send an
  // `Authorization: Bearer <token>` header instead. Tokens in the URL query are
  // deliberately not accepted, because URLs end up in logs.
  io.use((socket, next) => {
    const fromAuth = socket.handshake.auth?.token;
    const header = socket.handshake.headers.authorization;
    const token =
      typeof fromAuth === 'string' ? fromAuth : header?.startsWith('Bearer ') ? header.slice(7) : undefined;
    if (!token) return next(new Error('UNAUTHORIZED'));
    try {
      const payload = jwt.verify(token, config.jwtAccessSecret) as { sub: string; exp: number };
      socket.data.userId = payload.sub;
      socket.data.exp = payload.exp;
      next();
    } catch {
      next(new Error('UNAUTHORIZED'));
    }
  });

  io.on('connection', async (socket: Socket) => {
    const userId: string = socket.data.userId;
    await socket.join(userRoom(userId));

    // A socket stays open long after the handshake. Without this, a socket opened
    // with a 15-minute token would keep receiving data forever. The client should
    // refresh its token and reconnect when it gets 'session.expired'.
    const msLeft = socket.data.exp * 1000 - Date.now();
    const expiry = setTimeout(() => {
      socket.emit('session.expired');
      socket.disconnect(true);
    }, Math.max(msLeft, 0));
    socket.on('disconnect', () => clearTimeout(expiry));

    try {
      socket.emit('notifications.unread', { count: await unreadCount(userId) });
    } catch (err) {
      logger.error({ err }, 'unread count failed');
    }
  });

  // Deliver committed domain events to the right user's sockets (on any instance).
  const unsubscribers = [
    bus.subscribe('notification', (n) => {
      io.to(userRoom(n.userId)).emit('notification', n);
    }),
    bus.subscribe('balance.updated', ({ userId, balance, transactionId }) => {
      io.to(userRoom(userId)).emit('balance.updated', { balance, transactionId });
    }),
  ];

  return {
    io,
    async close() {
      unsubscribers.forEach((off) => off());
      await new Promise<void>((resolve) => io.close(() => resolve()));
      await Promise.all(redisClients.map((c) => c.quit().catch(() => {})));
    },
  };
}
