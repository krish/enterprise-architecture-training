import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { config } from '../config.js';

export interface FxQuote {
  rate: number;
  asOf: string; // which minute the rate belongs to
  source: 'api' | 'cache' | 'none';
}

/**
 * STAGE 1: every order calls the FX API over the internet.
 * Simple, always fresh, and slow: one network round trip per order.
 */
@Injectable()
export class FxClient {
  async getRate(base: string, quote: string): Promise<FxQuote> {
    if (base === quote) return { rate: 1, asOf: new Date().toISOString(), source: 'none' };

    let res: Response;
    try {
      res = await fetch(`${config.fxApiUrl}/rates/${base}-${quote}`, {
        signal: AbortSignal.timeout(3000),
      });
    } catch {
      throw new ServiceUnavailableException('FX service unreachable');
    }
    if (res.status === 404) throw new ServiceUnavailableException(`Currency ${quote} not supported`);
    if (!res.ok) throw new ServiceUnavailableException(`FX service returned ${res.status}`);

    const body = (await res.json()) as { rate: number; asOf: string };
    return { rate: body.rate, asOf: body.asOf, source: 'api' };
  }
}
