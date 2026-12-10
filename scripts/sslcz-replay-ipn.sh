#!/usr/bin/env bash
# Dev only: re-sends the IPN for a real, already-paid SSLCommerz sandbox transaction.
# Use when the sandbox store doesn't deliver IPNs to your tunnel.
# Usage: bash scripts/sslcz-replay-ipn.sh <order_id> <tenant_id> [api_base_url]
set -euo pipefail
TRAN_ID="$1"
TENANT_ID="$2"
API="${3:-http://localhost:4000}"
STORE_ID="${SSLCOMMERZ_STORE_ID:-testbox}"
STORE_PASS="${SSLCOMMERZ_STORE_PASSWORD:-qwerty}"

# 1) Ask SSLCommerz for the real transaction (gives us val_id, amount, status).
Q=$(curl -s "https://sandbox.sslcommerz.com/validator/api/merchantTransIDvalidationAPI.php?tran_id=$TRAN_ID&store_id=$STORE_ID&store_passwd=$STORE_PASS&format=json")
get() { echo "$Q" | grep -o "\"$1\":\"[^\"]*\"" | head -1 | cut -d'"' -f4; }
STATUS=$(get status); VAL_ID=$(get val_id); AMOUNT=$(get amount); CURRENCY=$(get currency)
echo "SSLCommerz says: status=$STATUS val_id=$VAL_ID amount=$AMOUNT $CURRENCY"
[ -n "$VAL_ID" ] || { echo "No val_id - payment not completed?"; exit 1; }

# 2) Sign it exactly like SSLCommerz: md5 of sorted key=value pairs + md5(store password).
PW_MD5=$(printf '%s' "$STORE_PASS" | md5sum | cut -d' ' -f1)
STR="amount=$AMOUNT&currency=$CURRENCY&status=$STATUS&store_passwd=$PW_MD5&tran_id=$TRAN_ID&val_id=$VAL_ID&value_a=$TENANT_ID&value_b=$TRAN_ID"
SIGN=$(printf '%s' "$STR" | md5sum | cut -d' ' -f1)

# 3) POST it to our webhook, the same way SSLCommerz would.
curl -s -w "\nHTTP %{http_code}\n" -X POST "$API/api/v1/webhooks/sslcommerz" \
  -d "status=$STATUS" -d "tran_id=$TRAN_ID" -d "val_id=$VAL_ID" \
  -d "amount=$AMOUNT" -d "currency=$CURRENCY" \
  -d "value_a=$TENANT_ID" -d "value_b=$TRAN_ID" \
  -d "verify_key=amount,currency,status,tran_id,val_id,value_a,value_b" \
  -d "verify_sign=$SIGN"
