import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DbService } from '../db/db.service.js';
import { FxClient } from '../fx/fx.client.js';
import { InventoryClient } from '../inventory/inventory.client.js';
import { CATALOG } from './catalog.js';

export interface PlaceOrderInput {
  sku: string;
  quantity: number;
  currency?: string;
}

/** Measures how long one step takes, so the response can show where time went. */
async function timed<T>(fn: () => Promise<T>): Promise<[T, number]> {
  const start = performance.now();
  const result = await fn();
  return [result, Math.round(performance.now() - start)];
}

export function validate(input: PlaceOrderInput) {
  const sku = String(input?.sku ?? '').toUpperCase();
  const quantity = Number(input?.quantity);
  const currency = String(input?.currency ?? 'LKR').toUpperCase();
  const product = CATALOG[sku];

  if (!product) throw new BadRequestException(`Unknown sku. Try one of: ${Object.keys(CATALOG).join(', ')}`);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 100) {
    throw new BadRequestException('quantity must be a whole number from 1 to 100');
  }
  return { sku, quantity, currency, product };
}

/**
 * STAGE 1: synchronous.
 *
 *   client -> order-service -> FX API (AWS)        (wait)
 *                           -> inventory-service   (wait)
 *                           -> Postgres            (wait)
 *                           <- 201 Created
 *
 * The client waits for the sum of every step.
 */
@Injectable()
export class OrdersService {
  constructor(
    private readonly db: DbService,
    private readonly fx: FxClient,
    private readonly inventory: InventoryClient,
  ) {}

  async placeOrder(input: PlaceOrderInput) {
    const started = performance.now();
    const { sku, quantity, currency, product } = validate(input);
    const id = randomUUID();

    // 1. Price the order in the customer's currency (internet round trip to AWS).
    const [fx, fxMs] = await timed(() => this.fx.getRate('USD', currency));

    // 2. Reserve stock (HTTP call to inventory-service).
    const [reservation, inventoryMs] = await timed(() => this.inventory.reserve(id, sku, quantity));

    const total = Number((product.priceUsd * quantity * fx.rate).toFixed(2));
    const status = reservation.status === 'RESERVED' ? 'CONFIRMED' : 'REJECTED';

    // 3. Save the order.
    const [order, dbMs] = await timed(() =>
      this.db
        .query(
          `INSERT INTO orders (id, sku, quantity, currency, unit_price_usd, fx_rate, total, status, reason)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
          [id, sku, quantity, currency, product.priceUsd, fx.rate, total, status, reservation.reason ?? null],
        )
        .then((r) => r.rows[0]),
    );

    const result = {
      order,
      fx: { rate: fx.rate, asOf: fx.asOf, source: fx.source },
      timings: { fxMs, inventoryMs, dbMs, totalMs: Math.round(performance.now() - started) },
    };

    if (status === 'REJECTED') throw new ConflictException({ message: 'Out of stock', ...result });
    return result;
  }

  async get(id: string) {
    const { rows } = await this.db.query('SELECT * FROM orders WHERE id = $1', [id]);
    if (!rows[0]) throw new NotFoundException('Order not found');
    return rows[0];
  }

  async list(limit: number) {
    const safeLimit = Math.min(Math.max(Number.isFinite(limit) ? limit : 20, 1), 100);
    const { rows } = await this.db.query('SELECT * FROM orders ORDER BY created_at DESC LIMIT $1', [safeLimit]);
    return rows;
  }
}
