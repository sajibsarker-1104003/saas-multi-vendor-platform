import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { v7 as uuidv7 } from 'uuid';
import { TenantDatabase } from '@platform/database';
import { TenantContext } from '../../common/tenant.middleware';
import { InventoryService } from '../inventory/inventory.service';
import { CheckoutService } from '../checkout/checkout.service';

type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> };

/** Who is asking: a logged-in buyer (sub) or a guest holding a cart token. */
export interface CartOwner {
  ownerSub?: string;
  guestToken?: string;
}

export type LineProblem = 'UNAVAILABLE' | 'PRICE_CHANGED' | 'OUT_OF_STOCK' | 'NOT_ENOUGH_STOCK';

const MAX_LINES = 50;
const MAX_QTY = 99;
/** A checkout that crashed half-way leaves the cart locked; after this long it may be retried. */
const STALE_CHECKOUT_MINUTES = 2;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/;

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

@Injectable()
export class CartService {
  constructor(
    private readonly tenantDb: TenantDatabase,
    private readonly inventory: InventoryService,
    private readonly checkout: CheckoutService,
  ) {}

  /** The cart with today's prices, availability and what must be fixed before checkout. */
  async view(tenant: TenantContext, who: CartOwner) {
    const data = await this.tenantDb.withTenantTransaction(tenant.id, async (client) => {
      const cart = await this.findCart(client, tenant.id, who, false);
      if (!cart) return null;
      return { cart, lines: await this.readLines(client, tenant.id, cart.id) };
    });
    if (!data) return this.emptyView();
    return this.buildView(tenant, data.cart, data.lines);
  }

  /**
   * Put a SKU in the cart with this quantity (0 removes it). Creates the cart if needed; a new guest
   * cart's token is returned ONCE as cartToken: the client must keep it and send it as x-cart-token.
   */
  async setItem(tenant: TenantContext, who: CartOwner, body: { sellerId?: string; sku?: string; qty?: number }) {
    const sellerId = body?.sellerId;
    const sku = String(body?.sku ?? '').trim();
    const qty = body?.qty;
    if (typeof sellerId !== 'string' || !UUID_RE.test(sellerId)) throw new BadRequestException('sellerId must be a UUID');
    if (!sku) throw new BadRequestException('sku is required');
    if (!Number.isInteger(qty) || (qty as number) < 0 || (qty as number) > MAX_QTY) {
      throw new BadRequestException(`qty must be a whole number from 0 to ${MAX_QTY} (0 removes the item)`);
    }

    const { cart, cartToken, lines } = await this.tenantDb.withTenantTransaction(tenant.id, async (client) => {
      const found = await this.findCart(client, tenant.id, who, qty !== 0);
      if (!found) return { cart: null, cartToken: undefined, lines: [] }; // removing from no cart: nothing to do
      const { newToken, ...cart } = found;
      this.assertEditable(cart);

      if (qty === 0) {
        await client.query(`DELETE FROM cart_items WHERE tenant_id = $1 AND cart_id = $2 AND seller_id = $3 AND sku = $4`,
          [tenant.id, cart.id, sellerId, sku]);
      } else {
        const offer = await this.buyableOffer(client, tenant, sellerId, sku);
        const current = await client.query(
          `SELECT seller_id, sku FROM cart_items WHERE tenant_id = $1 AND cart_id = $2`, [tenant.id, cart.id]);
        const isNew = !current.rows.some((r) => r.seller_id === sellerId && r.sku === sku);
        if (isNew && current.rows.length >= MAX_LINES) throw new ConflictException(`A cart holds at most ${MAX_LINES} different items`);
        const sellers = new Set([...current.rows.map((r) => r.seller_id), sellerId]);
        if (sellers.size > tenant.maxSellersPerCart) {
          throw new ConflictException(`A cart can hold items from at most ${tenant.maxSellersPerCart} sellers`);
        }
        // A new line remembers today's price as the one the buyer agreed to; changing the quantity
        // of an existing line does not silently accept a new price (see acceptPrices).
        await client.query(
          `INSERT INTO cart_items (id, tenant_id, cart_id, seller_id, sku, qty, seen_price_minor)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (cart_id, seller_id, sku) DO UPDATE SET qty = EXCLUDED.qty, updated_at = NOW()`,
          [uuidv7(), tenant.id, cart.id, sellerId, sku, qty, offer.price_minor],
        );
      }
      await client.query(`UPDATE carts SET updated_at = NOW() WHERE tenant_id = $1 AND id = $2`, [tenant.id, cart.id]);
      return { cart, cartToken: newToken, lines: await this.readLines(client, tenant.id, cart.id) };
    });
    if (!cart) return this.emptyView();
    return { ...(await this.buildView(tenant, cart, lines)), ...(cartToken ? { cartToken } : {}) };
  }

  /** The buyer saw the new prices and agrees to them. */
  async acceptPrices(tenant: TenantContext, who: CartOwner) {
    const data = await this.tenantDb.withTenantTransaction(tenant.id, async (client) => {
      const cart = await this.findCart(client, tenant.id, who, false);
      if (!cart) throw new NotFoundException('No cart');
      this.assertEditable(cart);
      await client.query(
        `UPDATE cart_items ci SET seen_price_minor = o.price_minor, updated_at = NOW()
         FROM offers o
         WHERE ci.tenant_id = $1 AND ci.cart_id = $2
           AND o.tenant_id = ci.tenant_id AND o.seller_id = ci.seller_id AND o.sku = ci.sku`,
        [tenant.id, cart.id],
      );
      return { cart, lines: await this.readLines(client, tenant.id, cart.id) };
    });
    return this.buildView(tenant, data.cart, data.lines);
  }

  /** After login: move the guest cart's items into the buyer's cart (quantities add up, max 99). */
  async mergeGuestCart(tenant: TenantContext, ownerSub: string, guestToken: string | undefined) {
    if (!guestToken) throw new BadRequestException('Send the guest cart token in x-cart-token');
    const data = await this.tenantDb.withTenantTransaction(tenant.id, async (client) => {
      const guest = await this.findCart(client, tenant.id, { guestToken }, false);
      const mine = await this.findCart(client, tenant.id, { ownerSub }, true);
      const { newToken: _ignored, ...cart } = mine!;
      this.assertEditable(cart);
      if (guest) {
        this.assertEditable(guest);
        await client.query(
          `INSERT INTO cart_items (id, tenant_id, cart_id, seller_id, sku, qty, seen_price_minor)
           SELECT gen_random_uuid(), tenant_id, $3, seller_id, sku, qty, seen_price_minor
           FROM cart_items WHERE tenant_id = $1 AND cart_id = $2
           ON CONFLICT (cart_id, seller_id, sku)
             DO UPDATE SET qty = LEAST(${MAX_QTY}, cart_items.qty + EXCLUDED.qty), updated_at = NOW()`,
          [tenant.id, guest.id, cart.id],
        );
        await client.query(`UPDATE carts SET status = 'MERGED', updated_at = NOW() WHERE tenant_id = $1 AND id = $2`,
          [tenant.id, guest.id]);
      }
      return { cart, lines: await this.readLines(client, tenant.id, cart.id) };
    });
    return this.buildView(tenant, data.cart, data.lines);
  }

  /**
   * Place the order for everything in the cart, at the prices the buyer agreed to.
   * The cart is locked (CHECKING_OUT) meanwhile, so two tabs cannot order the same cart twice.
   * If placing the order fails, the cart is unlocked and kept as it was.
   */
  async checkoutCart(tenant: TenantContext, who: CartOwner, customerEmail: string | undefined, idempotencyKey: string) {
    const email = String(customerEmail ?? '').trim();
    if (!EMAIL_RE.test(email)) throw new BadRequestException('A valid customerEmail is required');
    if (!idempotencyKey) throw new BadRequestException('Idempotency-Key header is required');

    const { cartId, items } = await this.tenantDb.withTenantTransaction(tenant.id, async (client) => {
      const cart = await this.findCart(client, tenant.id, who, false);
      if (!cart) throw new NotFoundException('No cart');
      const lock = await client.query(
        `UPDATE carts SET status = 'CHECKING_OUT', checkout_started_at = NOW(), updated_at = NOW()
         WHERE tenant_id = $1 AND id = $2
           AND (status = 'ACTIVE'
                OR (status = 'CHECKING_OUT' AND checkout_started_at < NOW() - ($3::float8 * INTERVAL '1 minute')))
         RETURNING id`,
        [tenant.id, cart.id, STALE_CHECKOUT_MINUTES],
      );
      if (!lock.rows[0]) throw new ConflictException('This cart is already being checked out');
      const lines = await this.readLines(client, tenant.id, cart.id);
      if (lines.length === 0) throw new BadRequestException('Cart is empty');
      return {
        cartId: cart.id,
        items: lines.map((l) => ({ sellerId: l.seller_id, sku: l.sku, qty: l.qty, unitPriceMinor: Number(l.seen_price_minor) })),
      };
    }); // if this throws (empty cart, already locked), its transaction rolled back the lock too

    try {
      // Sending the agreed price makes checkout answer 409 PRICE_CHANGED instead of charging a new one.
      const order = await this.checkout.initiateCheckout(tenant, idempotencyKey, email, items);
      await this.tenantDb.withTenantTransaction(tenant.id, (client) =>
        client.query(
          `UPDATE carts SET status = 'CHECKED_OUT', order_group_id = $3, updated_at = NOW() WHERE tenant_id = $1 AND id = $2`,
          [tenant.id, cartId, order.orderGroupId],
        ),
      );
      return { ...order, cartId };
    } catch (err) {
      await this.tenantDb.withTenantTransaction(tenant.id, (client) =>
        client.query(
          `UPDATE carts SET status = 'ACTIVE', checkout_started_at = NULL, updated_at = NOW()
           WHERE tenant_id = $1 AND id = $2 AND status = 'CHECKING_OUT'`,
          [tenant.id, cartId],
        ),
      );
      throw err;
    }
  }

  // ---------- helpers ----------

  /**
   * Finds the caller's open cart (ACTIVE or CHECKING_OUT). With create=true makes one if missing;
   * a new guest cart comes back with newToken (the only time the raw token exists on the server).
   */
  private async findCart(client: Db, tenantId: string, who: CartOwner, create: boolean): Promise<any | null> {
    if (who.ownerSub) {
      const { rows } = await client.query(
        `SELECT id, status, checkout_started_at FROM carts
         WHERE tenant_id = $1 AND owner_sub = $2 AND status IN ('ACTIVE', 'CHECKING_OUT') FOR UPDATE`,
        [tenantId, who.ownerSub],
      );
      if (rows[0] || !create) return rows[0] ?? null;
      // Two first requests at once (two tabs) must not make two carts: the second waits, then reads the first's.
      await client.query(
        `INSERT INTO carts (id, tenant_id, owner_sub) VALUES ($1, $2, $3)
         ON CONFLICT (tenant_id, owner_sub) WHERE owner_sub IS NOT NULL AND status IN ('ACTIVE', 'CHECKING_OUT') DO NOTHING`,
        [uuidv7(), tenantId, who.ownerSub],
      );
      return this.findCart(client, tenantId, who, false);
    }
    if (who.guestToken) {
      const { rows } = await client.query(
        `SELECT id, status, checkout_started_at FROM carts
         WHERE tenant_id = $1 AND guest_token_hash = $2 AND status IN ('ACTIVE', 'CHECKING_OUT') FOR UPDATE`,
        [tenantId, hashToken(who.guestToken)],
      );
      if (rows[0]) return rows[0];
      // An unknown, finished or merged token: start a fresh guest cart if asked to.
    }
    if (!create) return null;
    const token = randomBytes(32).toString('base64url');
    const id = uuidv7();
    await client.query(`INSERT INTO carts (id, tenant_id, guest_token_hash) VALUES ($1, $2, $3)`, [id, tenantId, hashToken(token)]);
    return { id, status: 'ACTIVE', checkout_started_at: null, newToken: token };
  }

  private assertEditable(cart: { status: string; checkout_started_at: Date | null }) {
    if (cart.status !== 'CHECKING_OUT') return;
    const stale = cart.checkout_started_at && Date.now() - new Date(cart.checkout_started_at).getTime() > STALE_CHECKOUT_MINUTES * 60_000;
    if (!stale) throw new ConflictException('This cart is being checked out; wait a moment');
  }

  private async buyableOffer(client: Db, tenant: TenantContext, sellerId: string, sku: string) {
    const { rows } = await client.query(
      `SELECT o.price_minor, o.currency, o.status AS offer_status, p.status AS product_status, s.kyc_status
       FROM offers o
       JOIN products p ON p.tenant_id = o.tenant_id AND p.id = o.product_id
       JOIN sellers s ON s.tenant_id = o.tenant_id AND s.id = o.seller_id
       WHERE o.tenant_id = $1 AND o.seller_id = $2 AND o.sku = $3`,
      [tenant.id, sellerId, sku],
    );
    const o = rows[0];
    if (!o) throw new NotFoundException(`Not for sale in this store: seller ${sellerId}, SKU ${sku}`);
    if (o.offer_status !== 'ACTIVE' || o.product_status !== 'ACTIVE' || o.kyc_status !== 'VERIFIED' || o.currency !== tenant.currency) {
      throw new ConflictException(`SKU ${sku} is not available`);
    }
    return { price_minor: Number(o.price_minor) };
  }

  private async readLines(client: Db, tenantId: string, cartId: string) {
    const { rows } = await client.query(
      `SELECT ci.seller_id, s.store_name, ci.sku, ci.qty, ci.seen_price_minor,
              o.price_minor, o.currency, o.status AS offer_status, o.product_id,
              p.title AS product_title, p.status AS product_status, s.kyc_status
       FROM cart_items ci
       JOIN offers o ON o.tenant_id = ci.tenant_id AND o.seller_id = ci.seller_id AND o.sku = ci.sku
       JOIN products p ON p.tenant_id = o.tenant_id AND p.id = o.product_id
       JOIN sellers s ON s.tenant_id = o.tenant_id AND s.id = o.seller_id
       WHERE ci.tenant_id = $1 AND ci.cart_id = $2
       ORDER BY ci.created_at, ci.id`,
      [tenantId, cartId],
    );
    return rows;
  }

  private async buildView(tenant: TenantContext, cart: { id: string; status: string }, rows: any[]) {
    const lines = await Promise.all(
      rows.map(async (r) => {
        const price = Number(r.price_minor);
        const seen = Number(r.seen_price_minor);
        const problems: LineProblem[] = [];
        const unavailable = r.offer_status !== 'ACTIVE' || r.product_status !== 'ACTIVE'
          || r.kyc_status !== 'VERIFIED' || r.currency !== tenant.currency;
        let available: number | null = null;
        if (unavailable) problems.push('UNAVAILABLE');
        else {
          available = await this.inventory.available(tenant.id, r.seller_id, r.sku);
          if (available === 0) problems.push('OUT_OF_STOCK');
          else if (available !== null && available < r.qty) problems.push('NOT_ENOUGH_STOCK');
        }
        if (price !== seen) problems.push('PRICE_CHANGED');
        return {
          sellerId: r.seller_id,
          storeName: r.store_name,
          productId: r.product_id,
          productTitle: r.product_title,
          sku: r.sku,
          qty: r.qty,
          unitPriceMinor: price,
          seenPriceMinor: seen,
          lineTotalMinor: price * r.qty,
          // Exact counts stay private; only "how many can you still have", capped at what was asked.
          inStock: available === null ? null : available > 0,
          maxQtyAvailable: available === null ? null : Math.min(available, MAX_QTY),
          problems,
        };
      }),
    );
    return {
      cartId: cart.id,
      status: cart.status,
      currency: tenant.currency,
      lines,
      subtotalMinor: lines.reduce((sum, l) => sum + l.lineTotalMinor, 0),
      itemCount: lines.reduce((sum, l) => sum + l.qty, 0),
      canCheckout: lines.length > 0 && lines.every((l) => l.problems.length === 0) && cart.status === 'ACTIVE',
    };
  }

  private emptyView() {
    return { cartId: null, status: null, currency: null, lines: [], subtotalMinor: 0, itemCount: 0, canCheckout: false };
  }
}
