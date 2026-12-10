-- DEV ONLY: demo sellers + stock used by apps/web and scripts/smoke-e2e.sh.
-- Never run against production. Safe to run more than once.
-- Run with:  docker exec -i mv_postgres psql -U postgres -d marketplace < packages/database/seeds/dev_seed.sql
-- Redis stock (run separately):
--   docker exec mv_redis redis-cli SET hotpath:stock:018f45a0-9c12-7000-85f2-984e1b8c01aa:018f45a0-9c12-7000-85f2-984e1b8c9999:SKU-101 100
--   docker exec mv_redis redis-cli SET hotpath:stock:018f45a0-9c12-7000-85f2-984e1b8c02bb:018f45a0-9c12-7000-85f2-984e1b8c8888:SKU-201 100

INSERT INTO sellers (id, tenant_id, store_name, kyc_status, commission_bps)
VALUES
  ('018f45a0-9c12-7000-85f2-984e1b8c9999', '018f45a0-9c12-7000-85f2-984e1b8c01aa', 'DhakaMart Demo Seller', 'VERIFIED', 1000),
  ('018f45a0-9c12-7000-85f2-984e1b8c8888', '018f45a0-9c12-7000-85f2-984e1b8c02bb', 'GlobalShop Demo Seller', 'VERIFIED', 1000)
ON CONFLICT (id) DO NOTHING;
