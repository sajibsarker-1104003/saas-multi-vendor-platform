import { BadRequestException, Injectable } from "@nestjs/common";

export interface OfferCheckoutItem {
  sellerId: string;
  kycStatus: "PENDING" | "VERIFIED" | "REJECTED";
  unitPriceMinor: number;
  quantity: number;
  commissionBps: number;
}

export interface CommissionSnapshotLine {
  sellerId: string;
  grossMinor: number;
  commissionMinor: number;
  netSellerMinor: number;
  commissionBps: number;
}

@Injectable()
export class VendorFulfillmentService {
  private readonly defaultMaxSellersPerCheckout = 20;

  validateSellerCap(
    items: OfferCheckoutItem[],
    maxSellersPerCheckout = this.defaultMaxSellersPerCheckout,
  ): string[] {
    const uniqueSellers = Array.from(new Set(items.map((item) => item.sellerId)));
    if (uniqueSellers.length > maxSellersPerCheckout) {
      throw new BadRequestException(
        `Checkout exceeds max seller limit (${uniqueSellers.length} > ${maxSellersPerCheckout})`,
      );
    }
    return uniqueSellers;
  }

  buildCommissionSnapshot(items: OfferCheckoutItem[]): CommissionSnapshotLine[] {
    const bySeller = new Map<string, CommissionSnapshotLine>();

    for (const item of items) {
      if (item.kycStatus !== "VERIFIED") {
        throw new BadRequestException(`Seller ${item.sellerId} is not KYC verified`);
      }

      const grossMinor = item.unitPriceMinor * item.quantity;
      const commissionMinor = Math.round((grossMinor * item.commissionBps) / 10_000);
      const netSellerMinor = grossMinor - commissionMinor;

      const existing = bySeller.get(item.sellerId);
      if (!existing) {
        bySeller.set(item.sellerId, {
          sellerId: item.sellerId,
          grossMinor,
          commissionMinor,
          netSellerMinor,
          commissionBps: item.commissionBps,
        });
      } else {
        existing.grossMinor += grossMinor;
        existing.commissionMinor += commissionMinor;
        existing.netSellerMinor += netSellerMinor;
      }
    }

    return Array.from(bySeller.values());
  }
}
