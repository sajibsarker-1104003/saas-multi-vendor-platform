package main

import (
	"context"
	"fmt"

	"github.com/redis/go-redis/v9"
)

// reservationTTLSeconds: how long a reservation id is remembered (idempotent replay + release).
const reservationTTLSeconds = 24 * 60 * 60

// reserveScript runs inside Redis as ONE atomic step: no other command can run between the
// stock check and the decrement, so concurrent buyers can never take more than is in stock.
// KEYS[1]=stock key, KEYS[2]=reservation key; ARGV[1]=qty, ARGV[2]=reservation TTL (seconds).
// Returns {status, remaining}. status: 1 ok, 2 replay, 0 insufficient, -1 unknown offer.
var reserveScript = redis.NewScript(`
local qty = tonumber(ARGV[1])
if KEYS[2] ~= '' and redis.call('EXISTS', KEYS[2]) == 1 then
  return {2, tonumber(redis.call('GET', KEYS[1]) or '0')}
end
local cur = redis.call('GET', KEYS[1])
if not cur then
  return {-1, 0}
end
cur = tonumber(cur)
if cur < qty then
  return {0, cur}
end
local left = redis.call('DECRBY', KEYS[1], qty)
if KEYS[2] ~= '' then
  redis.call('SET', KEYS[2], qty, 'EX', tonumber(ARGV[2]))
end
return {1, left}
`)

// releaseScript gives back exactly what one reservation took, once.
// KEYS[1]=stock key, KEYS[2]=reservation key. Returns {status, remaining}: 1 ok, 0 not found.
var releaseScript = redis.NewScript(`
local qty = redis.call('GET', KEYS[2])
if not qty then
  return {0, tonumber(redis.call('GET', KEYS[1]) or '0')}
end
redis.call('DEL', KEYS[2])
return {1, redis.call('INCRBY', KEYS[1], tonumber(qty))}
`)

// commitScript ends a reservation without giving stock back: the sale is final.
// KEYS[1]=stock key, KEYS[2]=reservation key. Returns {status, remaining}: 1 ok, 0 not found.
var commitScript = redis.NewScript(`
local existed = redis.call('DEL', KEYS[2])
return {existed, tonumber(redis.call('GET', KEYS[1]) or '0')}
`)

// restockScript adds returned goods back, once per idempotency key.
// KEYS[1]=stock key, KEYS[2]=idempotency key; ARGV[1]=qty, ARGV[2]=key TTL (seconds).
// Returns {status, remaining}: 1 ok, 2 replay.
var restockScript = redis.NewScript(`
if redis.call('SET', KEYS[2], ARGV[1], 'NX', 'EX', tonumber(ARGV[2])) == false then
  return {2, tonumber(redis.call('GET', KEYS[1]) or '0')}
end
return {1, redis.call('INCRBY', KEYS[1], tonumber(ARGV[1]))}
`)

// adjustScript: a seller's stock correction, once per idempotency key, never below zero.
// KEYS[1]=stock key, KEYS[2]=idempotency key; ARGV[1]=signed delta, ARGV[2]=key TTL (seconds).
// Returns {status, remaining}: 1 ok, 2 replay, 0 would go negative.
var adjustScript = redis.NewScript(`
if redis.call('EXISTS', KEYS[2]) == 1 then
  return {2, tonumber(redis.call('GET', KEYS[1]) or '0')}
end
local delta = tonumber(ARGV[1])
local cur = tonumber(redis.call('GET', KEYS[1]) or '0')
if cur + delta < 0 then
  return {0, cur}
end
redis.call('SET', KEYS[2], ARGV[1], 'EX', tonumber(ARGV[2]))
return {1, redis.call('INCRBY', KEYS[1], delta)}
`)

type RedisStore struct {
	rdb *redis.Client
}

func NewRedisStore(ctx context.Context, addr string) (*RedisStore, error) {
	rdb := redis.NewClient(&redis.Options{Addr: addr})
	if err := rdb.Ping(ctx).Err(); err != nil {
		_ = rdb.Close()
		return nil, err
	}
	return &RedisStore{rdb: rdb}, nil
}

func stockKey(tenantID, offerID string) string { return "hotpath:stock:" + tenantID + ":" + offerID }

// The reservation key includes the tenant, so one store can't replay or release another's id.
func reservationKey(tenantID, reservationID string) string {
	if reservationID == "" {
		return ""
	}
	return "hotpath:res:" + tenantID + ":" + reservationID
}

func (r *RedisStore) Reserve(ctx context.Context, reservationID, tenantID, offerID string, qty int) (bool, int, string) {
	if tenantID == "" || offerID == "" || qty <= 0 {
		return false, 0, "INVALID_RESERVATION_PAYLOAD"
	}
	res, err := reserveScript.Run(ctx, r.rdb,
		[]string{stockKey(tenantID, offerID), reservationKey(tenantID, reservationID)},
		qty, reservationTTLSeconds,
	).Int64Slice()
	if err != nil || len(res) != 2 {
		return false, 0, "REDIS_ERROR"
	}
	remaining := int(res[1])
	switch res[0] {
	case 1:
		return true, remaining, ""
	case 2:
		return true, remaining, "IDEMPOTENT_REPLAY"
	case -1:
		// Stock is never invented: an offer must be stocked (SET hotpath:stock:...) first.
		return false, 0, "UNKNOWN_OFFER"
	default:
		return false, remaining, "INSUFFICIENT_STOCK"
	}
}

func (r *RedisStore) Release(ctx context.Context, reservationID, tenantID, offerID string, qty int) (bool, int, string) {
	if tenantID == "" || offerID == "" {
		return false, 0, "INVALID_RELEASE_PAYLOAD"
	}
	// Without a reservation id, "release" would let anyone add arbitrary stock.
	if reservationID == "" {
		return false, 0, "RESERVATION_ID_REQUIRED"
	}
	res, err := releaseScript.Run(ctx, r.rdb,
		[]string{stockKey(tenantID, offerID), reservationKey(tenantID, reservationID)},
	).Int64Slice()
	if err != nil || len(res) != 2 {
		return false, 0, "REDIS_ERROR"
	}
	if res[0] != 1 {
		return false, int(res[1]), "RESERVATION_NOT_FOUND"
	}
	return true, int(res[1]), ""
}

// SetStock is used by tests and seeding tools.
func (r *RedisStore) SetStock(ctx context.Context, tenantID, offerID string, qty int) error {
	if qty < 0 {
		return fmt.Errorf("negative stock")
	}
	return r.rdb.Set(ctx, stockKey(tenantID, offerID), qty, 0).Err()
}

func (r *RedisStore) Commit(ctx context.Context, reservationID, tenantID, offerID string) (bool, int, string) {
	if tenantID == "" || offerID == "" || reservationID == "" {
		return false, 0, "INVALID_COMMIT_PAYLOAD"
	}
	res, err := commitScript.Run(ctx, r.rdb,
		[]string{stockKey(tenantID, offerID), reservationKey(tenantID, reservationID)},
	).Int64Slice()
	if err != nil || len(res) != 2 {
		return false, 0, "REDIS_ERROR"
	}
	if res[0] != 1 {
		return false, int(res[1]), "RESERVATION_NOT_FOUND"
	}
	return true, int(res[1]), ""
}

func (r *RedisStore) Restock(ctx context.Context, idempotencyKey, tenantID, offerID string, qty int) (bool, int, string) {
	if tenantID == "" || offerID == "" || idempotencyKey == "" || qty <= 0 {
		return false, 0, "INVALID_RESTOCK_PAYLOAD"
	}
	res, err := restockScript.Run(ctx, r.rdb,
		[]string{stockKey(tenantID, offerID), "hotpath:restock:" + tenantID + ":" + idempotencyKey},
		qty, 30*24*60*60,
	).Int64Slice()
	if err != nil || len(res) != 2 {
		return false, 0, "REDIS_ERROR"
	}
	if res[0] == 2 {
		return true, int(res[1]), "IDEMPOTENT_REPLAY"
	}
	return true, int(res[1]), ""
}

func (r *RedisStore) Adjust(ctx context.Context, idempotencyKey, tenantID, offerID string, delta int) (bool, int, string) {
	if tenantID == "" || offerID == "" || idempotencyKey == "" || delta == 0 {
		return false, 0, "INVALID_ADJUST_PAYLOAD"
	}
	res, err := adjustScript.Run(ctx, r.rdb,
		[]string{stockKey(tenantID, offerID), "hotpath:adjust:" + tenantID + ":" + idempotencyKey},
		delta, 30*24*60*60,
	).Int64Slice()
	if err != nil || len(res) != 2 {
		return false, 0, "REDIS_ERROR"
	}
	switch res[0] {
	case 2:
		return true, int(res[1]), "IDEMPOTENT_REPLAY"
	case 0:
		return false, int(res[1]), "INSUFFICIENT_STOCK"
	}
	return true, int(res[1]), ""
}

func (r *RedisStore) Stock(ctx context.Context, tenantID, offerID string) (bool, int, string) {
	if tenantID == "" || offerID == "" {
		return false, 0, "INVALID_STOCK_PAYLOAD"
	}
	v, err := r.rdb.Get(ctx, stockKey(tenantID, offerID)).Int()
	if err == redis.Nil {
		return false, 0, "UNKNOWN_OFFER"
	}
	if err != nil {
		return false, 0, "REDIS_ERROR"
	}
	return true, v, ""
}
