/**
 * Prints live wallet events for one user, for manual testing.
 *
 *   npm run listen -- <accessToken> [http://localhost:3000]
 *
 * Then send that user a transfer from another terminal and watch it arrive.
 */
import { io } from 'socket.io-client';

const [token, url = 'http://localhost:3000'] = process.argv.slice(2);
if (!token) {
  console.error('Usage: npm run listen -- <accessToken> [url]');
  process.exit(1);
}

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const socket = io(url, { auth: { token }, transports: ['websocket'] });

socket.on('connect', () => console.log(`Connected to ${url}. Waiting for events...`));
socket.on('connect_error', (err) => {
  console.error(`Connection failed: ${err.message}`);
  process.exit(1);
});
socket.on('notifications.unread', ({ count }) => console.log(`Unread notifications: ${count}`));
socket.on('balance.updated', ({ balance }) => console.log(`Balance is now ${dollars(balance)}`));
socket.on('notification', (n) => {
  if (n.type === 'transfer.received') {
    const note = n.data.note ? ` "${n.data.note}"` : '';
    console.log(`💸 Received ${dollars(n.data.amount)} from ${n.data.from.fullName}${note}`);
  } else if (n.type === 'topup.succeeded') {
    console.log(`💳 Top-up of ${dollars(n.data.amount)} succeeded`);
  } else if (n.type === 'topup.failed') {
    console.log(`⚠️  Top-up of ${dollars(n.data.amount)} failed: ${n.data.reason}`);
  }
});
socket.on('session.expired', () => {
  console.log('Access token expired. Log in again and restart the listener.');
  process.exit(0);
});
