import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  const port = process.env.PORT || 4000;
  app.enableCors({
    origin: ["http://localhost:3000", "http://127.0.0.1:3000", "http://dhakamart.localhost:3000", "http://globalshop.localhost:3000"],
    methods: ["GET", "HEAD", "PUT", "PATCH", "POST", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "X-Tenant-Slug", "x-tenant-id", "Idempotency-Key", "idempotency-key"],
    exposedHeaders: ["Content-Type"],
    credentials: false,
  });
  await app.listen(port);
  console.log(`Core API listening on http://localhost:${port}`);
}

bootstrap();
