/**
 * Lightweight OpenAPI 3.0 path/component fragments shared across BFFs.
 * Full Swagger UI is mounted by core-api via @nestjs/swagger.
 */

export const openApiInfo = {
  title: 'SaaS Multi-Vendor Commerce Platform API',
  version: '0.3.0',
  description:
    'Phase 0 foundation: multi-tenant JWT (tid claim), RBAC, subdomain routing, outbox/Kafka, Temporal checkout.',
} as const;

export const securitySchemes = {
  bearerAuth: {
    type: 'http' as const,
    scheme: 'bearer',
    bearerFormat: 'JWT',
    description: 'OIDC access token from Keycloak. Must include `tid` claim for tenant scope.',
  },
  tenantHeader: {
    type: 'apiKey' as const,
    in: 'header' as const,
    name: 'x-tenant-id',
    description: 'Explicit tenant UUID (fallback when Host/subdomain cannot resolve).',
  },
};

/** CloudEvents envelope — matches outbox + Kafka payload contract */
export const cloudEventComponents = {
  CloudEvent: {
    type: 'object',
    required: ['id', 'type', 'tenant_id', 'occurred_at', 'version', 'trace_id', 'payload'],
    properties: {
      id: { type: 'string', format: 'uuid' },
      type: { type: 'string', example: 'com.platform.order.confirmed' },
      tenant_id: { type: 'string', format: 'uuid' },
      occurred_at: { type: 'string', format: 'date-time' },
      version: { type: 'string', example: '1.0' },
      trace_id: { type: 'string' },
      payload: { type: 'object', additionalProperties: true },
    },
  },
};
