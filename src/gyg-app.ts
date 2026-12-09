// A pretend GYG phone app, for approving orders by push. Authsignal sees a real device: it has its own key and
// makes the calls that Authsignal's mobile SDKs make.
//
// For demos only. It runs on localhost, and anyone using this computer can approve with it.
import { generateKeyPairSync, sign } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { fileURLToPath } from "node:url";
import { Authsignal } from "@authsignal/node";
import express from "express";
import { AUTH_ISSUER, AUTHSIGNAL_API_URL, AUTHSIGNAL_SECRET_KEY, GYG_APP_PORT, GYG_APP_URL } from "./config.ts";

interface Device {
  userId: string;
  publicKey: string;
  privateKey: string;
}

interface Request {
  id: string;
  terms: string;
  device: Device;
  expiresAt: number;
}

const DEVICE_FILE = fileURLToPath(new URL("../.gyg-app.json", import.meta.url));
const PAGE_FILE = fileURLToPath(new URL("./gyg-app.html", import.meta.url));
const ANSWER_WITHIN_MS = 50_000;
const REQUEST_TTL_MS = 2 * 60_000;
const TENANT_ID = new URL(AUTH_ISSUER).pathname.slice(1);

async function callAuthsignal(path: string, init: RequestInit = {}) {
  const res = await fetch(`${AUTHSIGNAL_API_URL}/client${path}`, {
    ...init,
    headers: {
      authorization: `Basic ${Buffer.from(`${TENANT_ID}:`).toString("base64")}`,
      "x-authsignal-tenant": TENANT_ID,
      "content-type": "application/json",
      ...init.headers,
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Authsignal returned ${res.status} for ${path.replace(/\?.*/, "")}: ${await res.text()}`);
  return (await res.json()) as any;
}

const signed = (message: string, { privateKey }: Device) => sign("sha256", Buffer.from(message), privateKey).toString("base64");

const keyQuery = ({ publicKey }: Device) => `?publicKey=${Buffer.from(publicKey).toString("base64url")}`;

function loadDevice(userId: string): Device | undefined {
  if (!existsSync(DEVICE_FILE)) return undefined;
  const saved: Device = JSON.parse(readFileSync(DEVICE_FILE, "utf8"));
  return saved.userId === userId ? saved : undefined;
}

/** Links this "phone" to the user's account. */
async function linkDevice(userId: string): Promise<Device> {
  const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const device = {
    userId,
    publicKey: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    privateKey: keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
  const authsignal = new Authsignal({ apiSecretKey: AUTHSIGNAL_SECRET_KEY, apiUrl: AUTHSIGNAL_API_URL });
  const { token } = await authsignal.track({ userId, action: "mcp-read", attributes: { scope: "add:authenticators" } });
  await callAuthsignal("/user-authenticators/push", {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({ publicKey: device.publicKey, deviceName: "Pretend GYG app", devicePlatform: "ios" }),
  });
  writeFileSync(DEVICE_FILE, JSON.stringify(device), { mode: 0o600 });
  return device;
}

export interface GygApp {
  server: Server;
  /** Call before an order that might need approval. */
  getReady: (userId: string) => Promise<void>;
  /** Call when Authsignal says there's something to approve. */
  onPush: (userId: string, id: string, terms: string) => void;
}

export async function startGygApp(userId: string): Promise<GygApp> {
  let device = loadDevice(userId) ?? (await linkDevice(userId));
  let request: Request | undefined;

  // A tenant can have phones unlinked after as little as a minute, so this links again when there's an order.
  const getReady = async (orderingUser: string) => {
    if (orderingUser !== userId) return;
    const linked = await callAuthsignal(`/user-authenticators/push${keyQuery(device)}`).catch(() => undefined);
    const linkedFor = linked?.expiresAt ? Date.parse(linked.expiresAt) - Date.now() : Infinity;
    if (linked && linkedFor > ANSWER_WITHIN_MS) return;
    await linkDevice(userId).then(
      (fresh) => (device = fresh),
      (error) => console.error("Couldn't link the GYG app:", error), // the order can still be approved another way
    );
  };

  const app = express();
  app.get("/", (_req, res) => res.sendFile(PAGE_FILE));
  app.get("/request", (_req, res) => {
    if (request && request.expiresAt < Date.now()) request = undefined;
    res.json(request ? { id: request.id, terms: request.terms } : null);
  });
  app.post("/answer", express.json(), async (req, res) => {
    // Other websites can send this a form, but not this header.
    if (!req.get("x-gyg-app")) return void res.sendStatus(403);
    const { id, approved } = req.body;
    if (!request || request.id !== id) return void res.sendStatus(409);
    await callAuthsignal("/flows/user-authenticators/push/challenge", {
      method: "POST",
      body: JSON.stringify({
        publicKey: request.device.publicKey,
        challengeId: id,
        approved: approved === true,
        signature: signed(id, request.device),
      }),
    });
    request = undefined;
    res.sendStatus(204);
  });

  const onPush: GygApp["onPush"] = (pushedTo, id, terms) => {
    if (pushedTo === userId) request = { id, terms, device, expiresAt: Date.now() + REQUEST_TTL_MS };
  };
  return new Promise((resolve) => {
    const server = app.listen(GYG_APP_PORT, "127.0.0.1", () => {
      console.log(`GYG app      ${GYG_APP_URL} (${userId})`);
      resolve({ server, getReady, onPush });
    });
  });
}
