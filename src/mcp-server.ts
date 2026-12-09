import type { Server } from "node:http";
import { Webhook } from "@authsignal/node";
import {
  createMcpExpressApp,
  getOAuthProtectedResourceMetadataUrl,
  mcpAuthMetadataRouter,
  type OAuthTokenVerifier,
  requireBearerAuth,
} from "@modelcontextprotocol/express";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { type AuthInfo, createMcpHandler, McpServer, OAuthError, OAuthErrorCode } from "@modelcontextprotocol/server";
import express from "express";
import { createRemoteJWKSet, errors, jwtVerify } from "jose";
import * as z from "zod";
import {
  ALLOWED_ORIGINS,
  AUTH_ISSUER,
  AUTHSIGNAL_API_URL,
  AUTHSIGNAL_SECRET_KEY,
  GROK_CLIENT_ID,
  GROK_MCP_URL,
  LOG_VIEW,
  MCP_PORT,
  MCP_URL,
  SCOPES,
  TOKEN_AUDIENCE,
} from "./config.ts";
import { discover } from "./discovery.ts";
import { grokSignIn } from "./grok.ts";
import type { GygApp } from "./gyg-app.ts";
import { MENU_VIEW_URI, registerMenuView } from "./menu-view/index.ts";
import { dollars, getMenu, listOrders, OrderError, placeOrder, quote } from "./ordering.ts";
import { createAuthsignalGuard, type Description } from "./with-authsignal.ts";

function createVerifier(issuer: string, jwksUri: string, audience: string, resource: URL): OAuthTokenVerifier {
  const jwks = createRemoteJWKSet(new URL(jwksUri));
  return {
    async verifyAccessToken(token): Promise<AuthInfo> {
      try {
        const { payload } = await jwtVerify(token, jwks, {
          issuer,
          audience,
          typ: "at+jwt", // an ID token is not an access token
          requiredClaims: ["sub", "exp"],
        });
        return {
          token,
          clientId: String(payload.client_id ?? payload.azp ?? "unknown"),
          scopes: [],
          expiresAt: payload.exp,
          resource,
          extra: { userId: payload.sub },
        };
      } catch (error) {
        // Being unable to fetch keys is our problem (500), not a bad token (401).
        if (error instanceof errors.JOSEError && !(error instanceof errors.JWKSTimeout)) {
          throw new OAuthError(OAuthErrorCode.InvalidToken, error.message);
        }
        throw error;
      }
    },
  };
}

const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });

const orderInput = z.object({
  items: z
    .array(z.object({ itemId: z.string(), quantity: z.number().int().min(1).max(50) }))
    .min(1)
    .max(20),
});

// Pages from before this was added don't send it.
const approvalInput = z.object({ approvalId: z.string().optional() });

interface Options {
  guard: ReturnType<typeof createAuthsignalGuard>;
  gygApp?: GygApp;
  /** Whether the client can show Authsignal's pages inside the menu page. */
  embed: boolean;
}

function buildServer(auth: AuthInfo, { guard, gygApp, embed }: Options) {
  const { withAuthsignal, isWaiting, statusOf, usePasskey, forget } = guard;
  const userId = String(auth.extra?.userId);
  const server = new McpServer({ name: "burrito", version: "0.6.0" });

  // These three are only for the menu page. They're above withAuthsignal because they don't need checking.
  server.registerTool(
    "check_approval",
    {
      description: "Check whether the user has approved an order.",
      inputSchema: approvalInput,
      annotations: { readOnlyHint: true },
      _meta: { ui: { visibility: ["app"] } },
    },
    async ({ approvalId }) => {
      const result = approvalId ? { status: await statusOf(userId, approvalId) } : { waiting: await isWaiting(userId) };
      return { ...json(result), structuredContent: result };
    },
  );
  server.registerTool(
    "use_passkey",
    { description: "Let the user approve their order with a passkey.", inputSchema: approvalInput, _meta: { ui: { visibility: ["app"] } } },
    async ({ approvalId }) => {
      const approvalUrl = await usePasskey(userId, approvalId);
      if (!approvalUrl) return { isError: true, content: [{ type: "text", text: "There's nothing to approve with a passkey." }] };
      return { ...json({ approvalUrl }), structuredContent: { approvalUrl } };
    },
  );
  server.registerTool(
    "cancel_approval",
    { description: "Withdraw an order the user hasn't approved.", inputSchema: approvalInput, _meta: { ui: { visibility: ["app"] } } },
    async ({ approvalId }) => {
      forget(userId, approvalId);
      return json({ status: "cancelled" });
    },
  );
  if (LOG_VIEW) {
    server.registerTool(
      "report_view",
      {
        description: "Log what the client lets the menu page do.",
        inputSchema: z.object({ report: z.string().max(4000) }),
        annotations: { readOnlyHint: true },
        _meta: { ui: { visibility: ["app"] } },
      },
      async ({ report }) => {
        console.log(`Menu page: ${JSON.stringify(report)}`);
        return json({ status: "logged" });
      },
    );
  }

  withAuthsignal(server, {
    userId,
    getReady: gygApp?.getReady,
    flow: (tool) => (tool === "place_order" ? "burrito-order" : "burrito-read"),
    sensitive: (tool) => tool === "place_order",
    describe: async (tool, args): Promise<Description> => {
      const agent = auth.clientId;
      if (tool !== "place_order") return { custom: { agent }, terms: tool };
      const { summary, orderTotal, itemsThisHour } = await quote(userId, orderInput.parse(args).items);
      return { custom: { agent, orderTotal, itemsThisHour }, terms: summary };
    },
    onError: (error) => ({
      isError: true,
      content: [{ type: "text", text: error instanceof OrderError ? error.message : "Something went wrong. Try again." }],
    }),
  });

  server.registerTool(
    "whoami",
    { description: "Show which user this connection acts for.", annotations: { readOnlyHint: true } },
    async () => json({ userId, clientId: auth.clientId }),
  );

  registerMenuView(server, { embed });
  registerAppTool(
    server,
    "get_menu",
    {
      title: "Menu",
      description:
        "Show the menu, with item ids and prices. Use it when the user wants food but hasn't said what. " +
        "Apps that can show it as cards do, with a button to order each item. So keep your reply to a few words, " +
        "and don't list the items or ask which one unless the user says they can't see them.",
      annotations: { readOnlyHint: true },
      _meta: { ui: { resourceUri: MENU_VIEW_URI } },
    },
    async () => {
      const items = (await getMenu()).map(({ id, name, description, priceCents }) => ({
        id,
        name,
        description,
        price: dollars(priceCents),
      }));
      return { ...json(items), structuredContent: { items } };
    },
  );

  server.registerTool(
    "list_orders",
    { description: "List the user's orders.", annotations: { readOnlyHint: true } },
    async () => json((await listOrders(userId)).map(({ orderNumber, lines }) => ({ orderNumber, lines }))),
  );

  registerAppTool(
    server,
    "place_order",
    {
      title: "Order",
      description:
        "Order food for the user. Low-risk orders go straight through. Others need the user's approval: tell the user, " +
        "then wait. Apps that can show the request do, and finish the order themselves. So when the user says they've " +
        "approved it, check list_orders, and only call this again, with the same arguments, if the order isn't there.",
      _meta: { ui: { resourceUri: MENU_VIEW_URI, visibility: ["model", "app"] } },
      inputSchema: orderInput,
      annotations: { destructiveHint: true, idempotentHint: false },
    },
    async ({ items }) => {
      const { summary } = await quote(userId, items);
      const { orderNumber, lines } = await placeOrder(userId, items);
      const result = { status: "confirmed", summary, orderNumber, lines };
      return { ...json(result), structuredContent: result };
    },
  );

  return server;
}

export async function startMcpServer(gygApp?: GygApp): Promise<Server> {
  const { url, metadata } = await discover(AUTH_ISSUER);
  if (metadata.issuer !== AUTH_ISSUER) {
    throw new Error(`${url} says its issuer is "${metadata.issuer}", but AUTH_ISSUER is "${AUTH_ISSUER}"`);
  }

  const guard = createAuthsignalGuard();

  const app = createMcpExpressApp({
    allowedHosts: ["localhost", "127.0.0.1", MCP_URL.hostname],
    allowedOrigins: ["localhost", "127.0.0.1", ...ALLOWED_ORIGINS],
  });
  const serve = (url: URL, audience: string, embed: boolean) => {
    const handler = createMcpHandler(({ authInfo }) => {
      if (!authInfo) throw new Error("unreachable: this is behind requireBearerAuth");
      return buildServer(authInfo, { guard, gygApp, embed });
    });
    const node = toNodeHandler(handler);
    app.all(
      url.pathname,
      requireBearerAuth({
        verifier: createVerifier(metadata.issuer, metadata.jwks_uri, audience, url),
        resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(url),
        expectedResource: url,
      }),
      (req, res) => void node(req, res, req.body),
    );
  };

  if (GROK_CLIENT_ID) {
    app.use(grokSignIn(metadata)); // ahead of the other metadata, which answers for every address
    serve(GROK_MCP_URL, GROK_CLIENT_ID, false); // its sandbox doesn't give pages the cookies Authsignal's need
  }
  app.use(
    mcpAuthMetadataRouter({
      oauthMetadata: metadata,
      resourceServerUrl: MCP_URL,
      scopesSupported: SCOPES,
      resourceName: "Burrito ordering (mock)",
    }),
  );
  serve(MCP_URL, TOKEN_AUDIENCE, true);

  // Authsignal's push webhook. Its signature covers the exact text, so this goes ahead of anything that parses it.
  const outer = express();
  if (gygApp) {
    outer.post("/push", express.text({ type: "*/*" }), (req, res) => {
      let push: Record<string, unknown>;
      try {
        push = new Webhook(AUTHSIGNAL_SECRET_KEY).constructEvent(req.body, req.get("x-signature-v2") ?? "").data;
      } catch {
        return void res.sendStatus(401);
      }
      const { userId, challengeId } = push;
      gygApp.onPush(String(userId), String(challengeId), guard.termsOf(userId, challengeId) ?? "Your order");
      res.sendStatus(204);
    });
  }
  outer.use(app);

  return new Promise((resolve) => {
    const server = outer.listen(MCP_PORT, "127.0.0.1", () => {
      console.log(`MCP server   ${MCP_URL}\n${GROK_CLIENT_ID && `For Grok     ${GROK_MCP_URL}\n`}Issuer       ${AUTH_ISSUER}\nTool checks  ${AUTHSIGNAL_API_URL}`);
      resolve(server);
    });
  });
}
