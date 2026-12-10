import { Injectable, Logger } from "@nestjs/common";

export interface HotpathReserveInput {
  reservationId?: string;
  tenantId: string;
  offerId: string;
  quantity: number;
}

export interface HotpathReservationResult {
  reserved: boolean;
  fallbackUsed: boolean;
  remainingStock: number;
  reason?: string;
}

@Injectable()
export class HotpathClientService {
  private readonly logger = new Logger(HotpathClientService.name);
  private readonly baseUrl = process.env.HOTPATH_URL ?? "http://localhost:8088";
  private readonly timeoutMs = Number(process.env.HOTPATH_TIMEOUT_MS ?? 250);

  async reserveStock(input: HotpathReserveInput): Promise<HotpathReservationResult> {
    return this.postStock("/reserve", input);
  }

  async releaseStock(input: HotpathReserveInput): Promise<HotpathReservationResult> {
    return this.postStock("/release", input);
  }

  private async postStock(
    path: "/reserve" | "/release",
    input: HotpathReserveInput,
  ): Promise<HotpathReservationResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(`${this.baseUrl}${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-tenant-id": input.tenantId,
          ...(input.reservationId ? { "x-idempotency-key": input.reservationId } : {}),
        },
        body: JSON.stringify(input),
        signal: controller.signal,
      });
      const body = (await res.json().catch(() => ({}))) as {
        reserved?: boolean;
        remainingStock?: number;
        reason?: string;
      };
      return {
        reserved: Boolean(body.reserved ?? res.ok),
        fallbackUsed: false,
        remainingStock: Number(body.remainingStock ?? 0),
        reason: body.reason,
      };
    } catch (err) {
      this.logger.warn(`hotpath-go ${path} failed: ${(err as Error)?.message ?? err}`);
      // Fail closed. This used to answer reserved=true when hotpath-go was down, which
      // let every buyer through with no stock check at all (unlimited oversell).
      return {
        reserved: false,
        fallbackUsed: false,
        remainingStock: 0,
        reason: "HOTPATH_UNAVAILABLE",
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
