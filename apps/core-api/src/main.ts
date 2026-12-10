import './load-env'; // must stay the first import
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { openApiInfo } from '@platform/contracts';
import { checkAuthConfig } from './modules/auth/jwt.service';

async function bootstrap() {
  // Refuse to start with an auth setup that lets anyone forge a login (production), warn in dev.
  const { errors, warnings } = checkAuthConfig();
  for (const w of warnings) console.warn(`[auth] WARNING: ${w}`);
  if (errors.length) {
    for (const e of errors) console.error(`[auth] ${e}`);
    throw new Error('Unsafe auth configuration; the API will not start');
  }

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

  // Local/dev: allow unauthenticated smoke unless AUTH_OPTIONAL=false. Never in production
  // (it used to default to true there too, which skipped every role check for token-less requests).
  if (process.env.AUTH_OPTIONAL === undefined && process.env.NODE_ENV !== 'production') {
    process.env.AUTH_OPTIONAL = 'true';
  }

  await app.listen(port);
  console.log(`Core API listening on http://localhost:${port}`);
  console.log(`OpenAPI docs → http://localhost:${port}/docs`);
}

bootstrap();
