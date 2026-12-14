import { BadRequestException, Body, Controller, Get, HttpException, HttpStatus, Post } from '@nestjs/common';
import { StockService } from './stock.service.js';

@Controller()
export class StockController {
  constructor(private readonly stock: StockService) {}

  @Get('stock')
  list() {
    return this.stock.stock();
  }

  @Post('stock/reset')
  reset() {
    return this.stock.reset();
  }

  // Called synchronously by order-service in Stage 1 and 2.
  @Post('reservations')
  async reserve(@Body() body: { orderId: string; sku: string; quantity: number }) {
    if (!body?.orderId || !body?.sku || !Number.isInteger(body?.quantity)) {
      throw new BadRequestException('orderId, sku and quantity are required');
    }
    const result = await this.stock.reserve(body.orderId, body.sku, body.quantity);
    if (result.status === 'REJECTED') throw new HttpException(result, HttpStatus.CONFLICT);
    return result;
  }
}
