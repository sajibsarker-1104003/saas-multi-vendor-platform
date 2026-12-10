// In-memory stand-in for hotpath-go with the same rules as its Lua scripts:
// no invented stock, reservations remembered by id, release/commit once, restock idempotent.
export function fakeHotpath({ down = false } = {}) {
  const stock = new Map(); // `${tenant}:${offerId}` -> qty
  const reservations = new Map(); // `${tenant}:${id}` -> { offerId, qty }
  const restocks = new Set();
  const calls = [];
  const answer = (reserved, key, reason) => ({ reserved, fallbackUsed: false, remainingStock: stock.get(key) ?? 0, reason });

  const api = {
    stock,
    calls,
    set(tenantId, offerId, qty) { stock.set(`${tenantId}:${offerId}`, qty); },
    get(tenantId, offerId) { return stock.get(`${tenantId}:${offerId}`); },
    async reserveStock({ reservationId, tenantId, offerId, quantity }) {
      calls.push(["reserve", reservationId]);
      if (down) return { reserved: false, fallbackUsed: false, remainingStock: 0, reason: "HOTPATH_UNAVAILABLE" };
      const key = `${tenantId}:${offerId}`;
      if (reservations.has(`${tenantId}:${reservationId}`)) return answer(true, key, "IDEMPOTENT_REPLAY");
      if (!stock.has(key)) return answer(false, key, "UNKNOWN_OFFER");
      if (stock.get(key) < quantity) return answer(false, key, "INSUFFICIENT_STOCK");
      stock.set(key, stock.get(key) - quantity);
      reservations.set(`${tenantId}:${reservationId}`, { offerId, qty: quantity });
      return answer(true, key);
    },
    async releaseStock({ reservationId, tenantId, offerId }) {
      calls.push(["release", reservationId]);
      const key = `${tenantId}:${offerId}`;
      const r = reservations.get(`${tenantId}:${reservationId}`);
      if (!r) return answer(false, key, "RESERVATION_NOT_FOUND");
      reservations.delete(`${tenantId}:${reservationId}`);
      stock.set(key, stock.get(key) + r.qty);
      return answer(true, key);
    },
    async commitStock({ reservationId, tenantId, offerId }) {
      calls.push(["commit", reservationId]);
      const key = `${tenantId}:${offerId}`;
      if (!reservations.delete(`${tenantId}:${reservationId}`)) return answer(false, key, "RESERVATION_NOT_FOUND");
      return answer(true, key);
    },
    async restockStock({ reservationId, tenantId, offerId, quantity }) {
      calls.push(["restock", reservationId]);
      const key = `${tenantId}:${offerId}`;
      if (restocks.has(`${tenantId}:${reservationId}`)) return answer(true, key, "IDEMPOTENT_REPLAY");
      restocks.add(`${tenantId}:${reservationId}`);
      stock.set(key, (stock.get(key) ?? 0) + quantity);
      return answer(true, key);
    },
    async adjustStock({ reservationId, tenantId, offerId, quantity }) {
      calls.push(["adjust", reservationId]);
      if (down) return { reserved: false, fallbackUsed: false, remainingStock: 0, reason: "HOTPATH_UNAVAILABLE" };
      const key = `${tenantId}:${offerId}`;
      if (restocks.has(`${tenantId}:adjust:${reservationId}`)) return answer(true, key, "IDEMPOTENT_REPLAY");
      const cur = stock.get(key) ?? 0;
      if (cur + quantity < 0) return answer(false, key, "INSUFFICIENT_STOCK");
      restocks.add(`${tenantId}:adjust:${reservationId}`);
      stock.set(key, cur + quantity);
      return answer(true, key);
    },
    async getStock({ tenantId, offerId }) {
      if (down) return { reserved: false, fallbackUsed: false, remainingStock: 0, reason: "HOTPATH_UNAVAILABLE" };
      const key = `${tenantId}:${offerId}`;
      return stock.has(key) ? answer(true, key) : answer(false, key, "UNKNOWN_OFFER");
    },
    /** Pretend a reservation already exists (an order placed before this test). */
    preReserve(tenantId, reservationId, offerId, qty) {
      reservations.set(`${tenantId}:${reservationId}`, { offerId, qty });
    },
  };
  return api;
}
