# Keycloak (Phase 0)

Docker service: `keycloak` on **http://localhost:8081**

- Admin: `admin` / `admin`
- Create realm `platform`
- Client: `platform-api` (confidential or public SPA)
- Mapper: add protocol mapper **tid** (User attribute or hardcoded for demo tenants)
- Roles: `SUPER_ADMIN`, `TENANT_ADMIN`, `VENDOR_OWNER`, `VENDOR_STAFF`, `CUSTOMER`

Until the realm is imported, use **local JWT**:

```bash
curl -X POST http://localhost:4000/auth/local/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"admin@dhakamart.local","role":"TENANT_ADMIN","tenantId":"018f45a0-9c12-7000-85f2-984e1b8c01aa"}'
```

Set on core-api:

```
AUTH_JWKS_URL=http://localhost:8081/realms/platform/protocol/openid-connect/certs
AUTH_JWT_ISSUER=http://localhost:8081/realms/platform
```
