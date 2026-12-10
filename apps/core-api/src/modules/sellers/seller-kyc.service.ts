import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { createHmac } from 'node:crypto';
import { v7 as uuidv7 } from 'uuid';
import { TenantDatabase } from '@platform/database';
import { DomainEventType } from '@platform/contracts';
import { TenantContext } from '../../common/tenant.middleware';

export type BusinessType = 'INDIVIDUAL' | 'COMPANY';
export type IdType = 'NID' | 'PASSPORT' | 'TRADE_LICENSE';

export interface KycInput {
  legalName: string;
  businessType: BusinessType;
  idType: IdType;
  idNumber: string;
  payoutAccountRef?: string;
}

const BUSINESS_TYPES: BusinessType[] = ['INDIVIDUAL', 'COMPANY'];
const ID_TYPES: IdType[] = ['NID', 'PASSPORT', 'TRADE_LICENSE'];
const DEV_HMAC_SECRET = 'dev-only-kyc-hmac-secret';

/** Columns a client may see. The HMAC never leaves the server. */
const SUBMISSION_COLUMNS = `id, seller_id, status, legal_name, business_type, id_type, id_number_last4,
  payout_account_ref, submitted_by, submitted_at, reviewed_by, reviewed_at, rejection_reason`;

/** Postgres "unique violation" */
const isUniqueViolation = (err: unknown) => (err as { code?: string })?.code === '23505';

@Injectable()
export class SellerKycService {
  private readonly logger = new Logger(SellerKycService.name);
  private readonly hmacSecret: string;

  constructor(private readonly tenantDb: TenantDatabase) {
    const secret = process.env.KYC_HMAC_SECRET;
    if (!secret && process.env.NODE_ENV === 'production') {
      throw new Error('KYC_HMAC_SECRET must be set in production');
    }
    if (!secret) this.logger.warn('KYC_HMAC_SECRET not set: using a dev-only secret');
    this.hmacSecret = secret || DEV_HMAC_SECRET;
  }

  /** Same ID typed with spaces/dashes/lowercase gives the same fingerprint. */
  idFingerprint(idType: IdType, idNumber: string): { last4: string; hmac: string } {
    const normalized = idNumber.replace(/[\s-]/g, '').toUpperCase();
    return {
      last4: normalized.slice(-4),
      hmac: createHmac('sha256', this.hmacSecret).update(`${idType}:${normalized}`).digest('hex'),
    };
  }

  validateKyc(input: KycInput): KycInput {
    const legalName = String(input?.legalName ?? '').trim();
    if (legalName.length < 2 || legalName.length > 255) {
      throw new BadRequestException('legalName must be 2-255 characters');
    }
    if (!BUSINESS_TYPES.includes(input.businessType)) {
      throw new BadRequestException(`businessType must be one of ${BUSINESS_TYPES.join(', ')}`);
    }
    if (!ID_TYPES.includes(input.idType)) {
      throw new BadRequestException(`idType must be one of ${ID_TYPES.join(', ')}`);
    }
    const id = String(input.idNumber ?? '').replace(/[\s-]/g, '');
    // NID: 10, 13 or 17 digits. Passport / trade licence: 6-30 letters or digits.
    const ok = input.idType === 'NID' ? /^(\d{10}|\d{13}|\d{17})$/.test(id) : /^[A-Za-z0-9]{6,30}$/.test(id);
    if (!ok) {
      throw new BadRequestException(
        input.idType === 'NID' ? 'NID must be 10, 13 or 17 digits' : `${input.idType} number must be 6-30 letters or digits`,
      );
    }
    const payout = input.payoutAccountRef?.trim();
    if (payout !== undefined && (payout.length < 4 || payout.length > 255)) {
      throw new BadRequestException('payoutAccountRef must be 4-255 characters');
    }
    return { legalName, businessType: input.businessType, idType: input.idType, idNumber: id, payoutAccountRef: payout || undefined };
  }

  /** A logged-in user opens a store in this tenant. One store per login per tenant. */
  async apply(tenant: TenantContext, ownerSub: string, storeName: string) {
    const name = String(storeName ?? '').trim();
    if (name.length < 2 || name.length > 255) throw new BadRequestException('storeName must be 2-255 characters');
    const id = uuidv7();
    try {
      return await this.tenantDb.withTenantTransaction(tenant.id, async (client) => {
        const { rows } = await client.query(
          `INSERT INTO sellers (id, tenant_id, store_name, kyc_status, owner_sub)
           VALUES ($1, $2, $3, 'PENDING', $4)
           RETURNING id, store_name, kyc_status, commission_bps, created_at`,
          [id, tenant.id, name, ownerSub],
        );
        return rows[0];
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw new ConflictException('You already have a store in this marketplace');
      throw err;
    }
  }

  /** The caller's store and its KYC history (newest first). */
  async getMine(tenant: TenantContext, ownerSub: string) {
    return this.tenantDb.withTenantTransaction(tenant.id, async (client) => {
      const seller = await this.findOwnedSeller(client, tenant.id, ownerSub, false);
      const { rows } = await client.query(
        `SELECT ${SUBMISSION_COLUMNS} FROM seller_kyc_submissions
         WHERE tenant_id = $1 AND seller_id = $2 ORDER BY submitted_at DESC, id DESC`,
        [tenant.id, seller.id],
      );
      return { seller, submissions: rows };
    });
  }

  async submitKyc(tenant: TenantContext, ownerSub: string, raw: KycInput) {
    const input = this.validateKyc(raw);
    const { last4, hmac } = this.idFingerprint(input.idType, input.idNumber);
    try {
      return await this.tenantDb.withTenantTransaction(tenant.id, async (client) => {
        const seller = await this.findOwnedSeller(client, tenant.id, ownerSub, true);
        if (seller.kyc_status === 'VERIFIED') throw new ConflictException('Store is already verified');

        const id = uuidv7();
        const { rows } = await client.query(
          `INSERT INTO seller_kyc_submissions
             (id, tenant_id, seller_id, legal_name, business_type, id_type, id_number_last4, id_number_hmac,
              payout_account_ref, submitted_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           RETURNING ${SUBMISSION_COLUMNS}`,
          [id, tenant.id, seller.id, input.legalName, input.businessType, input.idType, last4, hmac,
            input.payoutAccountRef ?? null, ownerSub],
        );
        // A rejected store that tries again is back to "waiting for review".
        await client.query(
          `UPDATE sellers SET kyc_status = 'PENDING', updated_at = NOW(), version = version + 1
           WHERE tenant_id = $1 AND id = $2`,
          [tenant.id, seller.id],
        );
        await this.outbox(client, tenant.id, 'SELLER_KYC_SUBMITTED', seller.id, { submissionId: id });
        return rows[0];
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw new ConflictException('A KYC submission is already waiting for review');
      throw err;
    }
  }

  /**
   * Review queue for the store admin. duplicate_id_sellers counts OTHER stores in this tenant that used
   * the same ID: a warning for the reviewer, not an automatic rejection (and never shown to the applicant).
   */
  async listForReview(tenant: TenantContext, status = 'SUBMITTED', limit = 50) {
    if (!['SUBMITTED', 'APPROVED', 'REJECTED'].includes(status)) {
      throw new BadRequestException('status must be SUBMITTED, APPROVED or REJECTED');
    }
    const n = Math.min(Math.max(Number(limit) || 50, 1), 200);
    return this.tenantDb.withTenantTransaction(tenant.id, async (client) => {
      const { rows } = await client.query(
        `SELECT k.id, k.seller_id, s.store_name, k.status, k.legal_name, k.business_type, k.id_type,
                k.id_number_last4, k.payout_account_ref, k.submitted_by, k.submitted_at,
                k.reviewed_by, k.reviewed_at, k.rejection_reason,
                (SELECT count(DISTINCT o.seller_id)::int FROM seller_kyc_submissions o
                  WHERE o.tenant_id = k.tenant_id AND o.id_number_hmac = k.id_number_hmac
                    AND o.seller_id <> k.seller_id AND o.status <> 'REJECTED') AS duplicate_id_sellers
         FROM seller_kyc_submissions k JOIN sellers s ON s.id = k.seller_id
         WHERE k.tenant_id = $1 AND k.status = $2
         ORDER BY k.submitted_at ASC, k.id ASC LIMIT $3`,
        [tenant.id, status, n],
      );
      return rows;
    });
  }

  async approve(tenant: TenantContext, reviewerSub: string, submissionId: string) {
    return this.decide(tenant, reviewerSub, submissionId, 'APPROVED');
  }

  async reject(tenant: TenantContext, reviewerSub: string, submissionId: string, reason: string) {
    const why = String(reason ?? '').trim();
    if (why.length < 5 || why.length > 500) throw new BadRequestException('reason must be 5-500 characters');
    return this.decide(tenant, reviewerSub, submissionId, 'REJECTED', why);
  }

  private async decide(
    tenant: TenantContext,
    reviewerSub: string,
    submissionId: string,
    decision: 'APPROVED' | 'REJECTED',
    reason?: string,
  ) {
    return this.tenantDb.withTenantTransaction(tenant.id, async (client) => {
      const { rows } = await client.query(
        `SELECT id, seller_id, status, submitted_by, payout_account_ref FROM seller_kyc_submissions
         WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [tenant.id, submissionId],
      );
      const sub = rows[0];
      if (!sub) throw new NotFoundException('KYC submission not found');
      if (sub.status !== 'SUBMITTED') throw new ConflictException(`Submission was already ${sub.status}`);
      if (sub.submitted_by === reviewerSub) throw new ForbiddenException('You cannot review your own store');

      await client.query(
        `UPDATE seller_kyc_submissions
         SET status = $3, reviewed_by = $4, reviewed_at = NOW(), rejection_reason = $5
         WHERE tenant_id = $1 AND id = $2`,
        [tenant.id, submissionId, decision, reviewerSub, reason ?? null],
      );
      if (decision === 'APPROVED') {
        // The payout account only ever changes through a reviewed submission.
        await client.query(
          `UPDATE sellers SET kyc_status = 'VERIFIED',
             payout_account_ref = COALESCE($3, payout_account_ref), updated_at = NOW(), version = version + 1
           WHERE tenant_id = $1 AND id = $2`,
          [tenant.id, sub.seller_id, sub.payout_account_ref],
        );
        await this.outbox(client, tenant.id, DomainEventType.SELLER_APPROVED, sub.seller_id, { submissionId });
      } else {
        await client.query(
          `UPDATE sellers SET kyc_status = 'REJECTED', updated_at = NOW(), version = version + 1
           WHERE tenant_id = $1 AND id = $2`,
          [tenant.id, sub.seller_id],
        );
        await this.outbox(client, tenant.id, 'SELLER_KYC_REJECTED', sub.seller_id, { submissionId, reason });
      }
      this.logger.log(`KYC ${decision} for seller ${sub.seller_id} (submission ${submissionId}) by ${reviewerSub}`);
      return { submissionId, sellerId: sub.seller_id, status: decision };
    });
  }

  private async findOwnedSeller(
    client: { query: (sql: string, params: unknown[]) => Promise<{ rows: any[] }> },
    tenantId: string,
    ownerSub: string,
    lock: boolean,
  ) {
    const { rows } = await client.query(
      `SELECT id, store_name, kyc_status, commission_bps, payout_account_ref, created_at
       FROM sellers WHERE tenant_id = $1 AND owner_sub = $2${lock ? ' FOR UPDATE' : ''}`,
      [tenantId, ownerSub],
    );
    if (!rows[0]) throw new NotFoundException('You have no store in this marketplace yet: POST /api/v1/sellers first');
    return rows[0];
  }

  private async outbox(
    client: { query: (sql: string, params: unknown[]) => Promise<unknown> },
    tenantId: string,
    eventType: string,
    sellerId: string,
    payload: Record<string, unknown>,
  ) {
    await client.query(
      `INSERT INTO outbox_events (id, tenant_id, event_type, aggregate_id, payload) VALUES ($1, $2, $3, $4, $5)`,
      [uuidv7(), tenantId, eventType, sellerId, JSON.stringify({ sellerId, ...payload })],
    );
  }
}
