#!/usr/bin/env bash
# Dev only: Keycloak-এ seller user বানায় এবং DB-তে owner_sub সেট করে
set -euo pipefail

read -rp "Keycloak URL (http://localhost:8081): " KC
read -rp "Realm (platform): " REALM
read -rp "Keycloak admin username (admin): " KC_ADMIN
read -rsp "Keycloak admin password: " KC_PASS; echo
read -rp "নতুন seller username (seller1): " SUSER
read -rsp "নতুন seller password: " SPASS; echo

# admin token (master realm, admin-cli)
TOKEN=$(curl -sf -X POST "$KC/realms/master/protocol/openid-connect/token" \
  -d grant_type=password -d client_id=admin-cli \
  --data-urlencode "username=$KC_ADMIN" --data-urlencode "password=$KC_PASS" \
  | python3 -c 'import sys,json;print(json.load(sys.stdin)["access_token"])')
AUTH=(-H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json")
API="$KC/admin/realms/$REALM"

# user বানানো (409 = আগে থেকেই আছে, সমস্যা নেই)
curl -s -o /dev/null -w "create user: %{http_code}\n" "${AUTH[@]}" -X POST "$API/users" \
  -d "{\"username\":\"$SUSER\",\"email\":\"$SUSER@example.com\",\"enabled\":true,\"emailVerified\":true,\"firstName\":\"Seller\",\"lastName\":\"Test\",\"credentials\":[{\"type\":\"password\",\"value\":\"$SPASS\",\"temporary\":false}]}"

UID_=$(curl -sf "${AUTH[@]}" "$API/users?username=$SUSER&exact=true" \
  | python3 -c 'import sys,json;print(json.load(sys.stdin)[0]["id"])')

# VENDOR_OWNER role না থাকলে বানানো
curl -s -o /dev/null -w "create role: %{http_code}\n" "${AUTH[@]}" -X POST "$API/roles" -d '{"name":"VENDOR_OWNER"}'
ROLE=$(curl -sf "${AUTH[@]}" "$API/roles/VENDOR_OWNER")
curl -s -o /dev/null -w "map role: %{http_code}\n" "${AUTH[@]}" -X POST "$API/users/$UID_/role-mappings/realm" -d "[$ROLE]"

echo "sub (Keycloak user id) = $UID_"

# seller row-এর owner_sub বসানো (dev DB)
docker exec -i mv_postgres psql -U postgres -d marketplace -c \
  "UPDATE sellers SET owner_sub='$UID_' WHERE id='018f45a0-9c12-7000-85f2-984e1b8c9999';"
echo "done"
