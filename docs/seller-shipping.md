# Seller shipping

## কী বদলেছে
- `POST /api/v1/sub-orders/:subOrderId/ship` এখন `VENDOR_OWNER` role চায়। `TENANT_ADMIN` (role বড়) এখনো ship করতে পারে।
- Seller শুধু সেই sub-order ship করতে পারে যার `sub_orders.seller_id` তার seller-এর সাথে মেলে। মিলে না গেলে `403 This sub-order belongs to another seller`।
- Ownership মেলানো হয় `sellers.owner_sub` দিয়ে, যা token-এর `sub`-এর সাথে তুলনা হয়।
- `VENDOR_STAFF` এখনো ship করতে পারে না।

## Dev test (শুধু local)
Keycloak-এ seller user তৈরি: `scripts/create-seller-user.sh`।

Keycloak-এর `platform-web` client-এ dev-এর জন্য:
- Direct access grants চালু।
- `tid` hardcoded claim = DhakaMart tenant ID।

Seller hisebe token (Keycloak):
```bash
TOKEN=$(curl -sf -X POST "http://localhost:8081/realms/platform/protocol/openid-connect/token" \
  -d grant_type=password -d client_id=platform-web \
  -d username=<SELLER_USERNAME> -d password=<SELLER_PASSWORD> \
  | python3 -c 'import sys,json;print(json.load(sys.stdin)["access_token"])')
```

Ship:
```bash
curl -sS -X POST "http://localhost:4000/api/v1/sub-orders/<SUB_ID>/ship" \
  -H "Authorization: Bearer $TOKEN" -H "x-tenant-id: 018f45a0-9c12-7000-85f2-984e1b8c01aa"
```

## Production-এর আগে
- `tid` hardcoded claim সরিয়ে প্রতি user-এর আলাদা tenant attribute ব্যবহার।
- `platform-web`-এর direct access grants বন্ধ।
- `AUTH_OPTIONAL=true` বন্ধ, না হলে token ছাড়া ship-এর ownership check এড়িয়ে যায়।
- `/auth/local/login` production-এ বন্ধ (এটা এমনিতেই `NODE_ENV=production`-এ বন্ধ হয়)।
