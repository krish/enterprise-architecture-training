import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { setTimeout as sleep } from 'node:timers/promises';
import { config } from '../config.js';
import { DbService } from '../db/db.service.js';

const INITIAL_STOCK: Record<string, number> = {
  'TSHIRT-001': 1000,
  'DENIM-002': 200,
  'HOODIE-003': 50, // a limited drop: runs out during the load test
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS stock (
  sku         text PRIMARY KEY,
  available   int  NOT NULL CHECK (available >= 0),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS reservations (
  order_id    uuid PRIMARY KEY,          -- one reservation per order, ever
  sku         text NOT NULL,
  quantity    int  NOT NULL,
  status      text NOT NULL,             -- RESERVED | REJECTED
  reason      text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
`;

export interface Reservation {
  orderId: string;
  status: 'RESERVED' | 'REJECTED';
  reason?: string;
  duplicate: boolean; // true if we had already processed this order
}

@Injectable()
export class StockService implements OnModuleInit {
  private readonly logger = new Logger(StockService.name);

  constructor(private readonly db: DbService) {}

  async onModuleInit() {
    await this.db.query(SCHEMA);
    for (const [sku, qty] of Object.entries(INITIAL_STOCK)) {
      await this.db.query('INSERT INTO stock (sku, available) VALUES ($1, $2) ON CONFLICT (sku) DO NOTHING', [sku, qty]);
    }
  }

  /**
   * Reserve stock for an order.
   *
   * Idempotent: the order id is the primary key of `reservations`, so asking
   * twice for the same order never takes stock twice. It returns the first
   * answer again. This matters from Stage 3, when messages can arrive twice.
   */
  async reserve(orderId: string, sku: string, quantity: number): Promise<Reservation> {
    await sleep(config.latencyMs);

    return this.db.transaction(async (tx) => {
      const claimed = await tx.query(
        `INSERT INTO reservations (order_id, sku, quantity, status) VALUES ($1, $2, $3, 'PENDING')
         ON CONFLICT (order_id) DO NOTHING RETURNING order_id`,
        [orderId, sku, quantity],
      );

      if (claimed.rowCount === 0) {
        const { rows } = await tx.query('SELECT status, reason FROM reservations WHERE order_id = $1', [orderId]);
        this.logger.warn(`Duplicate request for order ${orderId}: returning the earlier result`);
        return { orderId, status: rows[0].status, reason: rows[0].reason ?? undefined, duplicate: true };
      }

      const taken = await tx.query(
        `UPDATE stock SET available = available - $2, updated_at = now()
         WHERE sku = $1 AND available >= $2`,
        [sku, quantity],
      );
      const status = taken.rowCount === 1 ? 'RESERVED' : 'REJECTED';
      const reason = status === 'REJECTED' ? 'Not enough stock' : undefined;

      await tx.query('UPDATE reservations SET status = $2, reason = $3 WHERE order_id = $1', [orderId, status, reason ?? null]);
      return { orderId, status, reason, duplicate: false };
    });
  }

  async stock() {
    const { rows } = await this.db.query('SELECT sku, available, updated_at FROM stock ORDER BY sku');
    return rows;
  }

  /** Put stock back to the starting numbers between experiments. */
  async reset() {
    await this.db.transaction(async (tx) => {
      await tx.query('DELETE FROM reservations');
      for (const [sku, qty] of Object.entries(INITIAL_STOCK)) {
        await tx.query(
          `INSERT INTO stock (sku, available) VALUES ($1, $2)
           ON CONFLICT (sku) DO UPDATE SET available = EXCLUDED.available, updated_at = now()`,
          [sku, qty],
        );
      }
    });
    return this.stock();
  }
}
