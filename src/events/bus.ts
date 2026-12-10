import { EventEmitter } from 'events';
import { logger } from '../logger';

export interface Notification {
  id: number;
  userId: string;
  type: 'transfer.received' | 'topup.succeeded' | 'topup.failed';
  data: Record<string, unknown>;
  readAt: Date | null;
  createdAt: Date;
}

/** Events published AFTER a database transaction commits. */
export interface DomainEvents {
  notification: Notification;
  'balance.updated': { userId: string; balance: number; transactionId: string };
}

/**
 * In-process event bus. Services publish what happened; the realtime layer
 * decides how to deliver it. This keeps Socket.IO out of the money code.
 */
class Bus {
  private emitter = new EventEmitter();

  publish<K extends keyof DomainEvents>(event: K, payload: DomainEvents[K]) {
    // A failing subscriber must never break the request that already moved money.
    for (const listener of this.emitter.listeners(event)) {
      try {
        (listener as (p: DomainEvents[K]) => void)(payload);
      } catch (err) {
        logger.error({ err, event }, 'event listener failed');
      }
    }
  }

  subscribe<K extends keyof DomainEvents>(event: K, listener: (payload: DomainEvents[K]) => void) {
    this.emitter.on(event, listener);
    return () => this.emitter.off(event, listener);
  }
}

export const bus = new Bus();
