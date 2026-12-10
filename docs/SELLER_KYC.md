# Seller onboarding and KYC (Phase 1, migration 007)

Only a store whose `sellers.kyc_status` is `VERIFIED` can sell (checkout answers 409 otherwise) or be
paid out. KYC is how a store gets there.

## Flow

1. A logged-in user opens a store: `POST /api/v1/sellers {"storeName": "..."}` -> `kyc_status = PENDING`.
   One store per login per marketplace (409 on a second one).
2. The owner submits KYC: `POST /api/v1/sellers/me/kyc`
   `{"legalName", "businessType": INDIVIDUAL|COMPANY, "idType": NID|PASSPORT|TRADE_LICENSE, "idNumber", "payoutAccountRef"?}`.
   NID must be 10, 13 or 17 digits. One open submission at a time.
3. A store admin (`TENANT_ADMIN` token for this store, or `SUPER_ADMIN`) reviews:
   - `GET /api/v1/admin/kyc?status=SUBMITTED` (oldest first)
   - `POST /api/v1/admin/kyc/:id/approve` -> store `VERIFIED`, its payout account set from the submission
   - `POST /api/v1/admin/kyc/:id/reject {"reason"}` -> store `REJECTED`; it may fix and submit again
4. The owner sees status and reasons: `GET /api/v1/sellers/me`.

Outbox events: `SELLER_KYC_SUBMITTED`, `com.platform.seller.approved`, `SELLER_KYC_REJECTED`.

## Rules worth knowing

- **No login, no access.** These routes return 401 without a token even when `AUTH_OPTIONAL=true`.
- **Four-eyes.** Whoever submitted cannot approve or reject it (403, and a database CHECK).
- **Admin token must belong to this store** (`tid` claim). A token with no `tid` is refused here.
- **Full ID numbers are not stored.** Only the last 4 digits (for the reviewer to compare with the
  document) and an HMAC fingerprint (`KYC_HMAC_SECRET`). The review queue shows
  `duplicate_id_sellers`: how many *other* stores used the same ID. It is a warning; the admin decides.
- **Payout account changes only through an approved submission.**
- **History is kept.** app_user has no DELETE on `seller_kyc_submissions`.

## Not built yet

- Document upload (NID photo, trade licence scan). Needs object storage with private, short-lived
  URLs. Until then the reviewer checks documents outside the system.
- Re-KYC of a verified store (e.g. to change the payout account) and suspending a store.
- Ownership via `tenant_memberships` (needs `users` rows, which app_user cannot create): the owner is
  `sellers.owner_sub` for now.
- With `AUTH_MODE=local`, `/auth/local/login` gives anyone any role. Dev only.
