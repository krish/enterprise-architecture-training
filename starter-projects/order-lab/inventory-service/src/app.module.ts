import { Module } from '@nestjs/common';
import { DbService } from './db/db.service.js';
import { StockController } from './stock/stock.controller.js';
import { StockService } from './stock/stock.service.js';

@Module({
  controllers: [StockController],
  providers: [DbService, StockService],
})
export class AppModule {}
