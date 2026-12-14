import './load-env.js';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { config } from './config.js';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.enableShutdownHooks();
  await app.listen(config.port);
  Logger.log(`inventory-service on http://localhost:${config.port}  (latency ${config.latencyMs} ms)`, 'Bootstrap');
}
await bootstrap();
