import { randomUUID } from "node:crypto";
import { GYG_API_KEY, GYG_URL } from "./config.ts";
import type { MenuItem, Order, OrderLine } from "./gyg-api.ts";

const HOUR_MS = 60 * 60 * 1000;

/** An error whose message is meant for the agent to read. */
export class OrderError extends Error {}

async function gyg<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${GYG_URL}${path}`, {
    ...init,
    headers: { ...init.headers, "x-api-key": GYG_API_KEY, "content-type": "application/json" },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`GYG API returned ${res.status} for ${path}`);
  return (await res.json()) as T;
}

export const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

const countItems = (lines: OrderLine[]) => lines.reduce((sum, line) => sum + line.quantity, 0);

export const getMenu = () => gyg<MenuItem[]>("/menu");

export const listOrders = (userId: string) => gyg<Order[]>(`/orders?customerId=${encodeURIComponent(userId)}`);

/** Prices an order. The agent only ever sends item ids and quantities. */
export async function quote(userId: string, lines: OrderLine[]) {
  const [items, orders] = await Promise.all([getMenu(), listOrders(userId)]);
  const menu = new Map(items.map((item) => [item.id, item]));
  let totalCents = 0;
  const parts = lines.map(({ itemId, quantity }) => {
    const item = menu.get(itemId);
    if (!item) throw new OrderError(`No menu item called "${itemId}". Call get_menu for valid ids.`);
    totalCents += item.priceCents * quantity;
    return `${quantity} x ${item.name}`;
  });
  const recent = orders.filter((order) => Date.now() - order.createdAt < HOUR_MS);
  return {
    summary: `${parts.join(", ")} (${dollars(totalCents)})`,
    orderTotal: totalCents / 100,
    // Counts earlier orders too, so splitting a big order into small ones doesn't hide it.
    itemsThisHour: countItems(lines) + recent.reduce((sum, order) => sum + countItems(order.lines), 0),
  };
}

export function placeOrder(userId: string, lines: OrderLine[]) {
  return gyg<Order>("/orders", {
    method: "POST",
    headers: { "idempotency-key": randomUUID() },
    body: JSON.stringify({ customerId: userId, lines }),
  });
}
