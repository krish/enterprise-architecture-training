import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { OrdersService } from './orders.service.js';
import type { PlaceOrderInput } from './orders.service.js';

@Controller('orders')
export class OrdersController {
  constructor(private readonly orders: OrdersService) {}

  // Stage 1 and 2: 201 Created, because the order is finished when we reply.
  @Post()
  @HttpCode(201)
  place(@Body() body: PlaceOrderInput) {
    return this.orders.placeOrder(body);
  }

  @Get()
  list(@Query('limit') limit?: string) {
    return this.orders.list(Number(limit ?? 20));
  }

  @Get(':id')
  get(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.orders.get(id);
  }
}
