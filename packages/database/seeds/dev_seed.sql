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
ON CONFLICT DO NOTHING;

-- Catalog (migration 008): the demo SKUs as products + offers, at the prices apps/web uses.
INSERT INTO products (id, tenant_id, created_by_seller_id, title, category)
VALUES
  ('018f45a0-9c12-7000-85f2-984e1b8c7101', '018f45a0-9c12-7000-85f2-984e1b8c01aa', '018f45a0-9c12-7000-85f2-984e1b8c9999', 'Demo Panjabi', 'Fashion'),
  ('018f45a0-9c12-7000-85f2-984e1b8c7201', '018f45a0-9c12-7000-85f2-984e1b8c02bb', '018f45a0-9c12-7000-85f2-984e1b8c8888', 'Demo T-Shirt', 'Fashion')
ON CONFLICT DO NOTHING;

INSERT INTO offers (id, tenant_id, product_id, seller_id, sku, price_minor, currency)
VALUES
  ('018f45a0-9c12-7000-85f2-984e1b8c7102', '018f45a0-9c12-7000-85f2-984e1b8c01aa', '018f45a0-9c12-7000-85f2-984e1b8c7101', '018f45a0-9c12-7000-85f2-984e1b8c9999', 'SKU-101', 150000, 'BDT'),
  ('018f45a0-9c12-7000-85f2-984e1b8c7202', '018f45a0-9c12-7000-85f2-984e1b8c02bb', '018f45a0-9c12-7000-85f2-984e1b8c7201', '018f45a0-9c12-7000-85f2-984e1b8c8888', 'SKU-201', 2500, 'USD')
ON CONFLICT DO NOTHING;
