#!/usr/bin/env bash
set -euo pipefail

API_URL="${API_URL:-http://localhost:4000}"
TENANT_ID="${TENANT_ID:-018f45a0-9c12-7000-85f2-984e1b8c01aa}"
SELLER_ID="${SELLER_ID:-018f45a0-9c12-7000-85f2-984e1b8c9999}"
SKU="${SKU:-SKU-101}"
IDEMPOTENCY_KEY="smoke-chk-$(date +%s)-$$"

# Dev only: remove payout records from earlier smoke runs so each run starts from a clean payout balance.
docker exec mv_postgres psql -U postgres -d marketplace -c "DELETE FROM seller_payouts WHERE reference LIKE 'smoke-payout-%';" > /dev/null
echo "Cleared earlier smoke payouts"

echo "=== 1. Creating Checkout Order ==="
CHK_RES=$(curl -sS -w "\n%{http_code}" -X POST "${API_URL}/api/v1/checkout" \
  -H "Content-Type: application/json" \
  -H "x-tenant-id: ${TENANT_ID}" \
  -H "Idempotency-Key: ${IDEMPOTENCY_KEY}" \
  -d "{\"customerEmail\":\"smoke@example.com\",\"items\":[{\"sellerId\":\"${SELLER_ID}\",\"sku\":\"${SKU}\",\"qty\":1,\"unitPriceMinor\":150000}]}")

CHK_CODE=$(echo "$CHK_RES" | tail -n1)
CHK_BODY=$(echo "$CHK_RES" | sed '$d')
echo "Checkout HTTP ${CHK_CODE}: ${CHK_BODY}"
test "$CHK_CODE" = "200" -o "$CHK_CODE" = "201"

ORDER_GROUP_ID=$(echo "$CHK_BODY" | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.orderGroupId||"")')
test -n "$ORDER_GROUP_ID"
echo "OrderGroupId: ${ORDER_GROUP_ID}"

echo "=== 2. Confirming Order via dev payment simulator ==="
WH_RES=$(curl -sS -w "\n%{http_code}" -X POST "${API_URL}/api/v1/dev/payments/simulate" \
  -H "Content-Type: application/json" \
  -H "x-tenant-id: ${TENANT_ID}" \
  -d "{\"provider\":\"sslcommerz\",\"orderGroupId\":\"${ORDER_GROUP_ID}\",\"eventType\":\"IPN_VALID\",\"eventId\":\"evt_smoke_$(date +%s)\"}")

WH_CODE=$(echo "$WH_RES" | tail -n1)
WH_BODY=$(echo "$WH_RES" | sed '$d')
echo "Webhook HTTP ${WH_CODE}: ${WH_BODY}"
test "$WH_CODE" = "200" -o "$WH_CODE" = "201"

echo "=== 2b. Shipping and delivering the seller's sub-order (payout needs a delivered order) ==="
SUB_ID=$(docker exec mv_postgres psql -U postgres -d marketplace -tAc "SELECT id FROM sub_orders WHERE order_group_id='${ORDER_GROUP_ID}' AND seller_id='${SELLER_ID}'")
test -n "$SUB_ID"
NET=$(docker exec mv_postgres psql -U postgres -d marketplace -tAc "SELECT seller_net_minor FROM sub_orders WHERE id='${SUB_ID}'")
test -n "$NET"
curl -sS -f -X POST "${API_URL}/api/v1/sub-orders/${SUB_ID}/ship" -H "x-tenant-id: ${TENANT_ID}" > /dev/null
curl -sS -f -X POST "${API_URL}/api/v1/dev/courier/simulate" \
  -H "Content-Type: application/json" -H "x-tenant-id: ${TENANT_ID}" \
  -d "{\"consignmentId\":\"MOCK-${SUB_ID}\",\"status\":\"DELIVERED\"}" > /dev/null
echo "Sub-order ${SUB_ID} delivered"

echo "=== 3. Checking Ledger Balance ==="
LED_RES=$(curl -sS -w "\n%{http_code}" -X GET "${API_URL}/api/v1/ledger/overview?limit=5" \
  -H "x-tenant-id: ${TENANT_ID}")

LED_CODE=$(echo "$LED_RES" | tail -n1)
LED_BODY=$(echo "$LED_RES" | sed '$d')
echo "Ledger HTTP ${LED_CODE}"
test "$LED_CODE" = "200"

IS_BALANCED=$(echo "$LED_BODY" | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(Boolean(d.summary && d.summary.isBalanced))')
echo "Ledger isBalanced: ${IS_BALANCED}"
test "$IS_BALANCED" = "true"

echo "=== 4. Settling Seller Payout (before the refund) ==="
PAY_RES=$(curl -sS -w "\n%{http_code}" -X POST "${API_URL}/api/v1/payouts/seller" \
  -H "Content-Type: application/json" \
  -H "x-tenant-id: ${TENANT_ID}" \
  -d "{\"sellerId\":\"${SELLER_ID}\",\"amountMinor\":${NET},\"payoutReference\":\"smoke-payout-$(date +%s)\"}")

PAY_CODE=$(echo "$PAY_RES" | tail -n1)
PAY_BODY=$(echo "$PAY_RES" | sed '$d')
echo "Payout HTTP ${PAY_CODE}: ${PAY_BODY}"
test "$PAY_CODE" = "200" -o "$PAY_CODE" = "201"

echo "=== 5. Issuing Refund & Restoring Stock ==="
REF_RES=$(curl -sS -w "\n%{http_code}" -X POST "${API_URL}/api/v1/orders/${ORDER_GROUP_ID}/refund" \
  -H "Content-Type: application/json" \
  -H "x-tenant-id: ${TENANT_ID}" \
  -d "{\"reason\":\"SMOKE_TEST_REFUND\",\"restoreStock\":true,\"sellerId\":\"${SELLER_ID}\",\"sku\":\"${SKU}\",\"qty\":1}")

REF_CODE=$(echo "$REF_RES" | tail -n1)
REF_BODY=$(echo "$REF_RES" | sed '$d')
echo "Refund HTTP ${REF_CODE}: ${REF_BODY}"
test "$REF_CODE" = "200" -o "$REF_CODE" = "201"

echo "=== SMOKE TEST PASSED ==="
