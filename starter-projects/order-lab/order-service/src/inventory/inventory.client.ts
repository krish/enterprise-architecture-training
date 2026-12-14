import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { config } from '../config.js';

export interface ReservationResult {
  status: 'RESERVED' | 'REJECTED';
  reason?: string;
}

/**
 * Synchronous HTTP call to inventory-service.
 * If inventory is slow, every order is slow. If it is down, no order can be placed.
 */
@Injectable()
export class InventoryClient {
  async reserve(orderId: string, sku: string, quantity: number): Promise<ReservationResult> {
    let res: Response;
    try {
      res = await fetch(`${config.inventoryUrl}/reservations`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ orderId, sku, quantity }),
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      throw new ServiceUnavailableException('Inventory service unreachable');
    }

    const body = (await res.json().catch(() => ({}))) as ReservationResult;
    if (res.status === 409) return { status: 'REJECTED', reason: body.reason };
    if (!res.ok) throw new ServiceUnavailableException(`Inventory service returned ${res.status}`);
    return { status: 'RESERVED' };
  }
}
