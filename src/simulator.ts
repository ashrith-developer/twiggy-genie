// Moves orders PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED.
// Status is a function of time since placing, so if the server sleeps, the next read simply catches up.
// One timer per live order (no polling), which lets a serverless database go idle.
import { EventEmitter } from "node:events";
import type { Db } from "./db.ts";
import { config } from "./config.ts";

export type OrderStatus = "PLACED" | "ACCEPTED" | "PREPARING" | "OUT_FOR_DELIVERY" | "DELIVERED" | "CANCELLED";
const STAGES = Object.entries(config.simulator) as [OrderStatus, number][];

/** Emits (userId) as the event name with { order_id, status }. The SSE endpoint listens. */
export const orderBus = new EventEmitter().setMaxListeners(0);

/** Writes every stage whose time has come. Returns false when the order is finished. */
export function dueEvents(db: Db, orderId: string, now = Date.now()): Promise<boolean> {
  return db.tx(async (q) => {
    const [o] = await q("SELECT user_id, status, placed_at FROM orders WHERE id=$1 FOR UPDATE", [orderId]);
    if (!o || o.status === "CANCELLED" || o.status === "DELIVERED") return false;
    const placed = new Date(o.placed_at).getTime();
    const reached = STAGES.findIndex(([s]) => s === o.status); // -1 for PLACED
    let status: OrderStatus = o.status;
    for (const [next, seconds] of STAGES.slice(reached + 1)) {
      if (placed + seconds * 1000 > now) break;
      status = next;
      await q("INSERT INTO order_events VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", [orderId, next, new Date(placed + seconds * 1000)]);
    }
    if (status !== o.status) {
      await q("UPDATE orders SET status=$2 WHERE id=$1", [orderId, status]);
      // Tell listeners just after this transaction commits.
      setTimeout(() => orderBus.emit(o.user_id, { order_id: orderId, status }), 20).unref();
    }
    return status !== "DELIVERED";
  });
}

export function scheduleOrder(db: Db, order: { id: string; user_id: string; placed_at: Date }) {
  const age = Date.now() - new Date(order.placed_at).getTime();
  const next = STAGES.find(([, seconds]) => seconds * 1000 > age);
  const wait = next ? next[1] * 1000 - age + 50 : 0;
  setTimeout(async () => {
    try {
      if (await dueEvents(db, order.id)) scheduleOrder(db, order);
    } catch (e) {
      console.error(`simulator: ${order.id}:`, (e as Error).message); // the next read catches up
    }
  }, wait).unref();
}

/** On boot, pick up orders that were live when the server stopped. */
export async function resumeOrders(db: Db) {
  for (const o of await db.q("SELECT id,user_id,placed_at FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED')")) scheduleOrder(db, o);
}
