import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import pg from 'pg';
import { config } from '../config.js';

// Tables are created on start-up, so there is no separate migration step.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS orders (
  id              uuid PRIMARY KEY,
  sku             text        NOT NULL,
  quantity        int         NOT NULL CHECK (quantity > 0),
  currency        text        NOT NULL,
  unit_price_usd  numeric(12,2) NOT NULL,
  fx_rate         numeric(18,6) NOT NULL,
  total           numeric(14,2) NOT NULL,
  status          text        NOT NULL,
  reason          text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
`;

@Injectable()
export class DbService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DbService.name);
  readonly pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });

  async onModuleInit() {
    await this.pool.query(SCHEMA);
    this.logger.log('Database ready');
  }

  async onModuleDestroy() {
    await this.pool.end();
  }

  query<T extends pg.QueryResultRow = any>(sql: string, params: unknown[] = []) {
    return this.pool.query<T>(sql, params);
  }

  /** Runs fn inside BEGIN/COMMIT. Any error rolls everything back. */
  async transaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
}
