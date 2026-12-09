// Stands in for a customer's existing backend. It knows nothing about MCP or OAuth.
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import express from "express";
import { GYG_API_KEY, GYG_PORT } from "./config.ts";

export interface MenuItem {
  id: string;
  name: string;
  description: string;
  priceCents: number;
}

export interface OrderLine {
  itemId: string;
  quantity: number;
}

export interface Order {
  orderNumber: string;
  customerId: string;
  lines: OrderLine[];
  createdAt: number;
}

const MENU: MenuItem[] = [
  { id: "mini-burrito", name: "Mini chicken burrito", description: "A smaller one, for when you're only a bit hungry", priceCents: 490 },
  { id: "burrito", name: "Chicken burrito", description: "Grilled chicken, rice, black beans and salsa", priceCents: 1490 },
  { id: "party-box", name: "Burrito party box", description: "Ten chicken burritos, for the whole team", priceCents: 14900 },
  { id: "nachos", name: "Beef nachos", description: "Corn chips, beef, cheese, guacamole and sour cream", priceCents: 1690 },
  { id: "churros", name: "Churros", description: "Cinnamon sugar, with chocolate sauce for dipping", priceCents: 520 },
  { id: "soft-drink", name: "Soft drink", description: "Cold, with plenty of ice and a slice of lime", priceCents: 390 },
];

export function startGygApi(): Promise<Server> {
  const ordersByKey = new Map<string, Order>();
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    if (req.get("x-api-key") === GYG_API_KEY) return next();
    res.status(401).json({ error: "invalid_api_key" });
  });

  app.get("/menu", (_req, res) => void res.json(MENU));

  app.post("/orders", (req, res) => {
    const key = req.get("idempotency-key");
    if (!key) return void res.status(400).json({ error: "idempotency_key_required" });
    let order = ordersByKey.get(key);
    if (!order) {
      const { customerId, lines } = req.body;
      order = { orderNumber: `GYG-${randomUUID().slice(0, 6).toUpperCase()}`, customerId, lines, createdAt: Date.now() };
      ordersByKey.set(key, order);
    }
    res.status(201).json(order);
  });

  app.get("/orders", (req, res) => {
    res.json([...ordersByKey.values()].filter((o) => o.customerId === req.query.customerId));
  });

  return new Promise((resolve) => {
    const server = app.listen(GYG_PORT, "127.0.0.1", () => resolve(server));
  });
}
