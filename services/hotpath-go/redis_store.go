package main

import (
	"context"
	"strconv"
	"time"

	"github.com/redis/go-redis/v9"
)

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

func (r *RedisStore) Reserve(ctx context.Context, reservationID, tenantID, offerID string, qty int) (bool, int, string) {
	if tenantID == "" || offerID == "" || qty <= 0 {
		return false, 0, "INVALID_RESERVATION_PAYLOAD"
	}
	stockKey := "hotpath:stock:" + tenantID + ":" + offerID
	_ = r.rdb.SetNX(ctx, stockKey, 1000, 0).Err()

	if reservationID != "" {
		resKey := "hotpath:res:" + reservationID
		if prevStr, err := r.rdb.Get(ctx, resKey).Result(); err == nil {
			_ = prevStr
			cur, _ := r.rdb.Get(ctx, stockKey).Int()
			return true, cur, "IDEMPOTENT_REPLAY"
		}
		claimed, err := r.rdb.SetNX(ctx, resKey, strconv.Itoa(qty), 24*time.Hour).Result()
		if err != nil {
			return false, 0, "REDIS_ERROR"
		}
		if !claimed {
			cur, _ := r.rdb.Get(ctx, stockKey).Int()
			return true, cur, "IDEMPOTENT_REPLAY"
		}
		next, err := r.rdb.DecrBy(ctx, stockKey, int64(qty)).Result()
		if err != nil {
			_ = r.rdb.Del(ctx, resKey).Err()
			return false, 0, "REDIS_DECR_ERROR"
		}
		if next < 0 {
			restored, _ := r.rdb.IncrBy(ctx, stockKey, int64(qty)).Result()
			_ = r.rdb.Del(ctx, resKey).Err()
			return false, int(restored), "INSUFFICIENT_STOCK"
		}
		return true, int(next), ""
	}

	next, err := r.rdb.DecrBy(ctx, stockKey, int64(qty)).Result()
	if err != nil {
		return false, 0, "REDIS_DECR_ERROR"
	}
	if next < 0 {
		restored, _ := r.rdb.IncrBy(ctx, stockKey, int64(qty)).Result()
		return false, int(restored), "INSUFFICIENT_STOCK"
	}
	return true, int(next), ""
}

func (r *RedisStore) Release(ctx context.Context, reservationID, tenantID, offerID string, qty int) (bool, int, string) {
	if tenantID == "" || offerID == "" {
		return false, 0, "INVALID_RELEASE_PAYLOAD"
	}
	stockKey := "hotpath:stock:" + tenantID + ":" + offerID
	_ = r.rdb.SetNX(ctx, stockKey, 1000, 0).Err()

	releaseQty := qty
	if reservationID != "" {
		resKey := "hotpath:res:" + reservationID
		valStr, err := r.rdb.GetDel(ctx, resKey).Result()
		if err != nil {
			cur, _ := r.rdb.Get(ctx, stockKey).Int()
			return false, cur, "RESERVATION_NOT_FOUND"
		}
		parsed, err := strconv.Atoi(valStr)
		if err != nil || parsed <= 0 {
			cur, _ := r.rdb.Get(ctx, stockKey).Int()
			return false, cur, "INVALID_RELEASE_QTY"
		}
		releaseQty = parsed
	}
	if releaseQty <= 0 {
		cur, _ := r.rdb.Get(ctx, stockKey).Int()
		return false, cur, "INVALID_RELEASE_QTY"
	}
	next, err := r.rdb.IncrBy(ctx, stockKey, int64(releaseQty)).Result()
	if err != nil {
		return false, 0, "REDIS_INCR_ERROR"
	}
	return true, int(next), ""
}
