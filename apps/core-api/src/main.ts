import './load-env'; // must stay the first import
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { openApiInfo } from '@platform/contracts';

async function bootstrap() {
  // rawBody: Stripe signs the exact request bytes, so the webhook needs them unparsed.
  const app = await NestFactory.create(AppModule, { rawBody: true });
  const port = process.env.PORT || 4000;

  app.enableCors({
    origin: true,
    methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-Tenant-Slug',
      'x-tenant-id',
      'x-tenant-slug',
      'Idempotency-Key',
      'idempotency-key',
      'x-cart-token',
      'Host',
      'X-Forwarded-Host',
    ],
    exposedHeaders: ['Content-Type'],
    credentials: false,
  });

  const config = new DocumentBuilder()
    .setTitle(openApiInfo.title)
    .setDescription(openApiInfo.description)
    .setVersion(openApiInfo.version)
    .addBearerAuth(
      { type: 'http', scheme: 'bearer', bearerFormat: 'JWT', description: 'OIDC / local JWT with tid claim' },
      'bearerAuth',
    )
    .addApiKey({ type: 'apiKey', name: 'x-tenant-id', in: 'header' }, 'tenantHeader')
    .addServer(`http://localhost:${port}`, 'Local')
    .build();

  const document = SwaggerModule.createDocument(app, config);
  SwaggerModule.setup('docs', app, document, {
    jsonDocumentUrl: 'api-json',
  });

  // Local/dev: allow unauthenticated smoke unless AUTH_OPTIONAL=false
  if (process.env.AUTH_OPTIONAL === undefined) {
    process.env.AUTH_OPTIONAL = 'true';
  }

  await app.listen(port);
  console.log(`Core API listening on http://localhost:${port}`);
  console.log(`OpenAPI docs → http://localhost:${port}/docs`);
}

bootstrap();
