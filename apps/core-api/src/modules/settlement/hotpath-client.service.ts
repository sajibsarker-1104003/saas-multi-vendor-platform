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
  private readonly baseUrl = process.env.HOTPATH_URL ?? "http://localhost:8080";
  private readonly timeoutMs = Number(process.env.HOTPATH_TIMEOUT_MS ?? 1000);
  private readonly token = process.env.HOTPATH_TOKEN ?? "";

  async reserveStock(input: HotpathReserveInput): Promise<HotpathReservationResult> {
    return this.postStock("/reserve", input);
  }

  async releaseStock(input: HotpathReserveInput): Promise<HotpathReservationResult> {
    return this.postStock("/release", input);
  }

  async commitStock(input: HotpathReserveInput): Promise<HotpathReservationResult> {
    return this.postStock("/commit", input);
  }

  /** input.reservationId is the idempotency key for the restock. */
  async restockStock(input: HotpathReserveInput): Promise<HotpathReservationResult> {
    return this.postStock("/restock", input);
  }

  /** Seller stock correction. reservationId = idempotency key, quantity = signed delta. */
  async adjustStock(input: HotpathReserveInput): Promise<HotpathReservationResult> {
    return this.postStock("/adjust", input);
  }

  /** Read current stock. reserved=false + UNKNOWN_OFFER when the offer was never stocked. */
  async getStock(input: Omit<HotpathReserveInput, "quantity">): Promise<HotpathReservationResult> {
    return this.postStock("/stock", { ...input, quantity: 0 });
  }

  /** hotpath-go /health: "ok" with its backend, or "down". Never throws. */
  async health(): Promise<{ status: "ok" | "down"; backend?: string; error?: string }> {
    try {
      const res = await fetch(`${this.baseUrl}/health`, { signal: AbortSignal.timeout(this.timeoutMs) });
      const body = (await res.json().catch(() => ({}))) as { status?: string; backend?: string };
      return res.ok && body.status === "ok" ? { status: "ok", backend: body.backend } : { status: "down", error: `HTTP ${res.status}` };
    } catch (err) {
      return { status: "down", error: (err as Error)?.message ?? String(err) };
    }
  }

  private async postStock(
    path: "/reserve" | "/release" | "/commit" | "/restock" | "/adjust" | "/stock",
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
          ...(this.token ? { "x-hotpath-token": this.token } : {}),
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
        // e.g. 401 (wrong HOTPATH_TOKEN) has no JSON body: keep the status visible.
        reason: body.reason ?? (res.ok ? undefined : `HOTPATH_HTTP_${res.status}`),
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
