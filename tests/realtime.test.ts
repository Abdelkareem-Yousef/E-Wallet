import crypto from 'crypto';
import http from 'http';
import jwt from 'jsonwebtoken';
import { AddressInfo } from 'net';
import { io as connect, Socket } from 'socket.io-client';
import Stripe from 'stripe';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { config } from '../src/config';
import { pool } from '../src/db/pool';
import { setPaymentProvider } from '../src/modules/topups/payment-provider';
import { attachRealtime, Realtime } from '../src/realtime/socket';
import { auth, createUser, newKey, topUp, transfer } from './helpers';

let server: http.Server;
let realtime: Realtime;
let url: string;
const app = createApp();
const sockets: Socket[] = [];

beforeAll(async () => {
  server = http.createServer(app);
  realtime = await attachRealtime(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  url = `http://localhost:${(server.address() as AddressInfo).port}`;
});
afterEach(() => {
  sockets.splice(0).forEach((s) => s.disconnect());
});
afterAll(async () => {
  await realtime.close();
  await pool.end();
});

/** Opens a socket and records every event it receives. */
async function openSocket(token: string, baseUrl = url) {
  const socket = connect(baseUrl, { auth: { token }, transports: ['websocket'], reconnection: false });
  sockets.push(socket);
  const received: { event: string; payload: any }[] = [];
  socket.onAny((event, payload) => received.push({ event, payload }));
  await new Promise<void>((resolve, reject) => {
    socket.on('connect', () => resolve());
    socket.on('connect_error', reject);
  });
  return { socket, received };
}

function waitFor(socket: Socket, event: string, timeoutMs = 3000): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for "${event}"`)), timeoutMs);
    socket.once(event, (payload) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

const settle = (ms = 300) => new Promise((r) => setTimeout(r, ms));
const eventsNamed = (received: { event: string }[], name: string) => received.filter((r) => r.event === name);

describe('socket authentication', () => {
  it('rejects connections without a valid token', async () => {
    await expect(openSocket('not-a-jwt')).rejects.toThrow('UNAUTHORIZED');
    const forged = jwt.sign({ sub: crypto.randomUUID() }, 'wrong-secret');
    await expect(openSocket(forged)).rejects.toThrow('UNAUTHORIZED');
  });

  it('accepts the token in an Authorization header (e.g. Postman)', async () => {
    const alice = await createUser('Alice');
    const socket = connect(url, {
      transports: ['websocket'],
      reconnection: false,
      extraHeaders: { Authorization: `Bearer ${alice.token}` },
    });
    sockets.push(socket);
    expect(await waitFor(socket, 'notifications.unread')).toEqual({ count: 0 });
  });

  it('sends the unread count on connect', async () => {
    const alice = await createUser('Alice');
    // Listen before the connection opens, so the event can't be missed.
    const socket = connect(url, { auth: { token: alice.token }, transports: ['websocket'], reconnection: false });
    sockets.push(socket);
    expect(await waitFor(socket, 'notifications.unread')).toEqual({ count: 0 });
  });

  it('disconnects the socket when the access token expires', async () => {
    const alice = await createUser('Alice');
    const shortLived = jwt.sign({ sub: alice.id }, config.jwtAccessSecret, { expiresIn: 1 });
    const { socket } = await openSocket(shortLived);
    const expired = waitFor(socket, 'session.expired', 3000);
    const disconnected = waitFor(socket, 'disconnect', 3000);
    await Promise.all([expired, disconnected]);
    expect(socket.connected).toBe(false);
  });
});

describe('transfer notifications', () => {
  it('pushes the notification and new balance to the recipient', async () => {
    const alice = await createUser('Alice');
    const bob = await createUser('Bob');
    await topUp(alice.token, 5_000);
    const bobSocket = await openSocket(bob.token);

    const notification = waitFor(bobSocket.socket, 'notification');
    const balance = waitFor(bobSocket.socket, 'balance.updated');
    const res = await transfer(alice.token, bob.email, 1_250).expect(201);

    expect(await notification).toMatchObject({
      type: 'transfer.received',
      readAt: null,
      data: { amount: 1_250, transactionId: res.body.transaction.id, from: { email: alice.email, fullName: 'Alice' } },
    });
    expect(await balance).toEqual({ balance: 1_250, transactionId: res.body.transaction.id });
  });

  it('sends the sender a balance update but no notification', async () => {
    const alice = await createUser('Alice');
    const bob = await createUser('Bob');
    await topUp(alice.token, 5_000);
    const aliceSocket = await openSocket(alice.token);

    const balance = waitFor(aliceSocket.socket, 'balance.updated');
    await transfer(alice.token, bob.email, 1_000).expect(201);
    expect((await balance).balance).toBe(4_000);
    await settle();
    expect(eventsNamed(aliceSocket.received, 'notification')).toHaveLength(0);
  });

  it('reaches every device of the recipient, and nobody else', async () => {
    const alice = await createUser('Alice');
    const bob = await createUser('Bob');
    const carol = await createUser('Carol');
    await topUp(alice.token, 5_000);
    const bobPhone = await openSocket(bob.token);
    const bobLaptop = await openSocket(bob.token);
    const carolSocket = await openSocket(carol.token);

    const onPhone = waitFor(bobPhone.socket, 'notification');
    const onLaptop = waitFor(bobLaptop.socket, 'notification');
    await transfer(alice.token, bob.email, 500).expect(201);
    await Promise.all([onPhone, onLaptop]);
    await settle();
    expect(carolSocket.received.filter((r) => r.event !== 'notifications.unread')).toHaveLength(0);
  });

  it('sends nothing for a failed transfer or an idempotent replay', async () => {
    const alice = await createUser('Alice');
    const bob = await createUser('Bob');
    await topUp(alice.token, 1_000);
    const bobSocket = await openSocket(bob.token);

    await transfer(alice.token, bob.email, 5_000).expect(422); // insufficient funds
    const key = newKey();
    await transfer(alice.token, bob.email, 300, key).expect(201);
    await transfer(alice.token, bob.email, 300, key).expect(201); // replay
    await settle();

    expect(eventsNamed(bobSocket.received, 'notification')).toHaveLength(1);
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM notifications WHERE user_id = $1', [bob.id]);
    expect(rows[0].n).toBe(1); // the failed transfer left no notification row behind
  });
});

describe('top-up notifications', () => {
  it('pushes topup.succeeded and the new balance when Stripe confirms payment', async () => {
    setPaymentProvider({
      createPaymentIntent: async ({ idempotencyKey }) => ({ id: `pi_${idempotencyKey}`, clientSecret: 'cs_test' }),
    });
    const alice = await createUser('Alice');
    const aliceSocket = await openSocket(alice.token);
    const topup = (
      await request(app).post('/api/topups').set(auth(alice.token)).set('Idempotency-Key', newKey()).send({ amount: 3_000 }).expect(201)
    ).body;
    const { rows } = await pool.query('SELECT provider_payment_id FROM topups WHERE id = $1', [topup.id]);

    const payload = JSON.stringify({
      id: `evt_${crypto.randomUUID()}`, object: 'event', type: 'payment_intent.succeeded',
      data: { object: { id: rows[0].provider_payment_id, object: 'payment_intent', amount: 3_000, amount_received: 3_000, currency: 'usd' } },
    });
    const signature = new Stripe('sk_test_unused').webhooks.generateTestHeaderString({ payload, secret: 'whsec_test_secret' });

    const notification = waitFor(aliceSocket.socket, 'notification');
    const balance = waitFor(aliceSocket.socket, 'balance.updated');
    await request(app).post('/api/webhooks/stripe').set('Content-Type', 'application/json').set('Stripe-Signature', signature).send(payload).expect(200);

    expect(await notification).toMatchObject({ type: 'topup.succeeded', data: { topupId: topup.id, amount: 3_000 } });
    expect((await balance).balance).toBe(3_000);
  });
});

describe('notifications API', () => {
  it('lists notifications, counts unread and marks them read', async () => {
    const alice = await createUser('Alice');
    const bob = await createUser('Bob');
    await topUp(alice.token, 5_000);
    for (const amount of [100, 200, 300]) await transfer(alice.token, bob.email, amount).expect(201);

    let list = await request(app).get('/api/notifications').set(auth(bob.token)).expect(200);
    expect(list.body.unreadCount).toBe(3);
    expect(list.body.data.map((n: any) => n.data.amount)).toEqual([300, 200, 100]);

    const newest = list.body.data[0].id;
    let read = await request(app).post('/api/notifications/read').set(auth(bob.token)).send({ ids: [newest] }).expect(200);
    expect(read.body).toEqual({ updated: 1, unreadCount: 2 });

    const unreadOnly = await request(app).get('/api/notifications?unread=true').set(auth(bob.token)).expect(200);
    expect(unreadOnly.body.data).toHaveLength(2);

    read = await request(app).post('/api/notifications/read').set(auth(bob.token)).send({}).expect(200);
    expect(read.body).toEqual({ updated: 2, unreadCount: 0 });
  });

  it("can't mark someone else's notifications as read", async () => {
    const alice = await createUser('Alice');
    const bob = await createUser('Bob');
    await topUp(alice.token, 1_000);
    await transfer(alice.token, bob.email, 100).expect(201);
    const { rows } = await pool.query('SELECT id FROM notifications WHERE user_id = $1', [bob.id]);

    const res = await request(app).post('/api/notifications/read').set(auth(alice.token)).send({ ids: [rows[0].id] }).expect(200);
    expect(res.body.updated).toBe(0);
    const bobList = await request(app).get('/api/notifications').set(auth(bob.token)).expect(200);
    expect(bobList.body.unreadCount).toBe(1);
  });
});

describe.skipIf(!process.env.TEST_REDIS_URL)('multiple API instances (Redis adapter)', () => {
  it('delivers an event emitted on one instance to a socket on another', async () => {
    const original = config.redisUrl;
    config.redisUrl = process.env.TEST_REDIS_URL!;

    const servers = [http.createServer(), http.createServer()];
    const instances = await Promise.all(servers.map((s) => attachRealtime(s)));
    await Promise.all(servers.map((s) => new Promise<void>((r) => s.listen(0, r))));
    try {
      const alice = await createUser('Alice');
      const portB = (servers[1].address() as AddressInfo).port;
      const onB = await openSocket(alice.token, `http://localhost:${portB}`);
      await settle(200); // let the adapter subscriptions settle

      const received = waitFor(onB.socket, 'balance.updated');
      instances[0].io.to(`user:${alice.id}`).emit('balance.updated', { balance: 42, transactionId: 'cross-instance' });
      expect(await received).toEqual({ balance: 42, transactionId: 'cross-instance' });
    } finally {
      config.redisUrl = original;
      for (const i of instances) await i.close();
    }
  });
});
